/**
 * Turns an infra instance (from `infra.json`) into a transport factory the
 * engine can use. This is the only place that knows which transports exist.
 *
 * @module dsh-deploy/runtime
 */
import { getCredential, getCredentialText, parseCredentialValue } from './credentials.js'
import { readFileSync } from 'node:fs'
import { JumpServerApi } from './jumpserver-api.js'
import { connectSsh, JumpserverTransport, SshTransport } from './transport.js'
import { loadKnownHosts, saveKnownHosts } from './known-hosts.js'
import { jumpserverChecks, sshChecks, summarize } from './preflight.js'
import { normalizeOs } from './remote.js'

/**
 * Normalize one stored credential into ssh2 connection fields.
 * Accepted shapes:
 * - `"user:password"` (shorthand) or `"password"`
 * - `{ username, password }`
 * - `{ username, privateKey, passphrase }` (privateKey may be the key body itself)
 * - `{ username, agent }` (path to an ssh-agent socket)
 */
export function normalizeCredential(value) {
  if (typeof value === 'string') {
    return normalizeCredential(parseCredentialValue(value))
  }
  const out = { ...value }
  if (out.privateKeyPath && !out.privateKey) {
    out.privateKey = readFileSync(out.privateKeyPath)
    delete out.privateKeyPath
  }
  return out
}

async function credentialOf(name) {
  return normalizeCredential(await getCredential(name))
}

/**
 * @param {{infraName: string, infra: any, profile: any}} options
 * @returns {{kind: string, label: string, probe: () => Promise<string>, build: (target: any, log: (line: string) => void) => Promise<any>}}
 */
export function createInfraRuntime({ infraName, infra, profile, connectSshImpl = connectSsh, knownHostsLoader = loadKnownHosts, knownHostsSaver = saveKnownHosts }) {
  const kind = infra.kind ?? 'ssh'

  if (kind === 'jumpserver') {
    const sessionCredential = infra.session ?? `deploy/${infraName}-session`
    const api = async () => new JumpServerApi({
      baseUrl: infra.baseUrl,
      cookie: await getCredentialText(sessionCredential),
      insecureTls: infra.insecureTls !== false,
    })
    return {
      kind,
      label: `${infraName} (${infra.baseUrl})`,
      /** Everything knowable before a deploy: session, asset, account, protocols. */
      async probe(target = {}) {
        let user = null
        let asset = null
        let detail = null
        let error = null
        try {
          const client = await api()
          user = await client.profile()
          asset = await client.findAsset(target.asset ?? infra.asset ?? '')
          detail = await client.assetDetail(asset.id)
        } catch (problem) {
          error = problem.message
        }
        const checks = jumpserverChecks({
          sessionUser: user,
          asset,
          detail,
          accountName: target.account ?? infra.defaults?.account,
        })
        if (error) checks.push({ name: '探测', status: 'fail', detail: error })
        return { ...summarize(checks), kind: 'jumpserver' }
      },
      async checkConnectivity(target = {}) {
        const transport = new JumpserverTransport({
          api: await api(),
          asset: target.asset ?? infra.asset,
          account: target.account ?? infra.defaults?.account,
          koKoPort: infra.sshPort ?? 2222,
          log: () => {},
        })
        try {
          await transport.connect()
          return { ok: true, kind: 'jumpserver', checks: [{ name: '堡垒机与资产通道', status: 'ok', detail: 'SSH 连接已建立' }] }
        } finally {
          await transport.close()
        }
      },
      async build(target, log) {
        const transport = new JumpserverTransport({
          api: await api(),
          asset: target.asset,
          account: target.account ?? infra.defaults?.account,
          koKoPort: infra.sshPort ?? 2222,
          chunkSizeMB: profile.chunkSizeMB ?? 0,
          uploadRoot: target.uploadRoot ?? '/tmp',
          log,
        })
        return transport.connect()
      },
    }
  }

  if (kind === 'ssh') {
    return {
      kind,
      label: `${infraName} (direct ssh)`,
      async probe(target = {}) {
        const checks = sshChecks({
          host: target.host ?? infra.host,
          port: target.port ?? infra.port ?? 22,
          knownHosts: loadKnownHosts(),
          credentialName: target.credential,
          acceptNewHost: infra.acceptNewHost === true,
          os: normalizeOs(target.os ?? infra.os),
        })
        return { ...summarize(checks), kind: 'ssh' }
      },
      async checkConnectivity(target = {}) {
        const account = target.credential ? await credentialOf(target.credential) : {}
        const host = target.host ?? infra.host
        const port = target.port ?? infra.port ?? 22
        // Always refuse unknown host keys during a monitor check, even when a
        // deployment profile permits TOFU. Monitoring must never pin a key.
        const knownHosts = knownHostsLoader()
        const client = await connectSshImpl({
          host,
          port,
          username: target.username ?? account.username,
          password: account.password,
          privateKey: account.privateKey,
          passphrase: account.passphrase,
          agent: account.agent,
          readyTimeout: target.connectTimeoutMs ?? infra.connectTimeoutMs ?? 20000,
          os: normalizeOs(target.os ?? infra.os),
          hostTrust: {
            store: knownHosts,
            acceptNewHost: true,
            dirty: false,
            persist: knownHostsSaver,
          },
        })
        client.end()
        return { ok: true, kind: 'ssh', checks: [{ name: 'SSH 连接', status: 'ok', detail: `${host}:${port} 连接已建立` }] }
      },
      async build(target, log) {
        const account = target.credential ? await credentialOf(target.credential) : {}
        const host = target.host ?? infra.host
        const port = target.port ?? infra.port ?? 22
        // TOFU: an unknown host key is only accepted when the infra declares
        // `acceptNewHost: true`; otherwise the connection fails and the error
        // carries the fingerprint for a human to confirm.
        const store = loadKnownHosts()
        const hostTrust = {
          store,
          acceptNewHost: infra.acceptNewHost === true,
          dirty: false,
          persist: next => {
            saveKnownHosts(next)
            log(`host key recorded for ${host}:${port}`)
          },
        }
        const transport = new SshTransport({
          host,
          port,
          username: target.username ?? account.username,
          password: account.password,
          privateKey: account.privateKey,
          passphrase: account.passphrase,
          agent: account.agent,
          readyTimeout: target.connectTimeoutMs ?? infra.connectTimeoutMs ?? 20000,
          os: normalizeOs(target.os ?? infra.os),
          chunkSizeMB: profile.chunkSizeMB ?? 0,
          hostTrust,
          log,
        })
        return transport.connect()
      },
    }
  }

  throw new Error(`unsupported infra kind "${kind}" (supported: jumpserver, ssh)`)
}
