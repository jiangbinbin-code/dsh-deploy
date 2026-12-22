/**
 * Transports move bytes and run commands on a target. The engine only knows
 * this interface; `ssh` (no bastion) and `jumpserver` (one-time connection
 * token, SSH login as `JMS-<token id>`) are two implementations of it.
 *
 * Both expose the same capabilities, so stage code never branches on which
 * transport is in use.
 *
 * @module dsh-deploy/transport
 */
import { Client } from 'ssh2'
import { closeSync, openSync, readSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'
import { quote } from './core.js'
import { createHostVerifier } from './known-hosts.js'
import { normalizeOs, putSftpFile, remoteOps } from './remote.js'

const READY_TIMEOUT_MS = 20000

function withTimeout(promise, ms, what) {
  return new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`${what} timed out after ${ms} ms`)), ms)
    promise.then(
      value => {
        clearTimeout(timer)
        done(value)
      },
      error => {
        clearTimeout(timer)
        fail(error)
      },
    )
  })
}

/**
 * Open an SSH connection and resolve once ready.
 * `hostTrust` carries the TOFU policy: the recorded store, whether an unknown
 * host may be accepted, and how to persist a newly accepted key.
 */
export function connectSsh({ host, port, username, password, privateKey, passphrase, agent, readyTimeout = READY_TIMEOUT_MS, hostTrust = null }, ClientType = Client) {
  const client = new ClientType()
  const verifier = hostTrust
    ? createHostVerifier({
        host,
        port,
        store: hostTrust.store,
        acceptNewHost: hostTrust.acceptNewHost === true,
        onAccept: () => {
          hostTrust.dirty = true
        },
      })
    : null
  return new Promise((done, fail) => {
    const timer = setTimeout(() => {
      client.end()
      fail(new Error(`SSH connect to ${host}:${port} timed out`))
    }, readyTimeout + 5000)
    client.once('ready', () => {
      clearTimeout(timer)
      if (verifier && hostTrust?.dirty && typeof hostTrust.persist === 'function') {
        hostTrust.persist(hostTrust.store)
      }
      done(client)
    })
    client.once('error', error => {
      clearTimeout(timer)
      fail(new Error(verifier?.failure() ?? `SSH connect to ${host}:${port} failed: ${error.message}`))
    })
    try {
      client.connect({
        host,
        port,
        username,
        ...(password ? { password } : {}),
        ...(privateKey ? { privateKey } : {}),
        ...(passphrase ? { passphrase } : {}),
        ...(agent ? { agent } : {}),
        readyTimeout,
        keepaliveInterval: 15000,
        ...(verifier ? { hostVerifier: verifier.verify } : {}),
      })
    } catch (error) {
      clearTimeout(timer)
      fail(error)
    }
  })
}

/** Run one command and collect stdout/stderr/exit code. */
function sshExec(client, command, timeoutMs = 120000) {
  return new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`remote command timed out after ${timeoutMs} ms: ${command}`)), timeoutMs)
    client.exec(command, (error, stream) => {
      if (error) {
        clearTimeout(timer)
        fail(error)
        return
      }
      let stdout = ''
      let stderr = ''
      stream.on('data', chunk => {
        stdout += chunk.toString('utf8')
      })
      stream.stderr.on('data', chunk => {
        stderr += chunk.toString('utf8')
      })
      stream.on('close', (code) => {
        clearTimeout(timer)
        done({ code: typeof code === 'number' ? code : 0, stdout, stderr })
      })
    })
  })
}

function sshSftp(client) {
  return new Promise((done, fail) => {
    client.sftp((error, sftp) => (error ? fail(error) : done(sftp)))
  })
}

function fastPut(sftp, localPath, remotePath, onProgress = null) {
  return new Promise((done, fail) => {
    if (onProgress === null) {
      sftp.fastPut(localPath, remotePath, error => (error ? fail(error) : done()))
      return
    }
    const options = {
      step: (transferred, chunk, total) => {
        try {
          onProgress({ sent: transferred, total })
        } catch {
          /* a broken progress callback must not abort the transfer */
        }
      },
    }
    try {
      sftp.fastPut(localPath, remotePath, options, error => (error ? fail(error) : done()))
    } catch {
      sftp.fastPut(localPath, remotePath, error => (error ? fail(error) : done()))
    }
  })
}

/**
 * Shared upload-with-resume behaviour: a big artifact (hundreds of MB) over a
 * bastion is slow and may hit a per-file limit, so it is split into parts and
 * reassembled remotely, then verified by SHA-256.
 */
async function uploadInParts({ sftp, exec, localPath, remotePath, chunkSizeMB, expectedSha, log, onProgress = null, os = 'linux' }) {
  const ops = remoteOps(os)
  const size = statSync(localPath).size
  const chunk = Math.max(1, chunkSizeMB) * 1024 * 1024
  if (size <= chunk) {
    await putSftpFile(sftp, localPath, remotePath, { os, onProgress })
  } else {
    const parts = Math.ceil(size / chunk)
    log(`artifact is ${(size / 1048576).toFixed(1)} MB -> uploading in ${parts} parts of ${chunkSizeMB} MB`)
    const fd = openSync(localPath, 'r')
    const partPaths = []
    try {
      for (let index = 0; index < parts; index += 1) {
        const buffer = Buffer.allocUnsafe(Math.min(chunk, size - index * chunk))
        readSync(fd, buffer, 0, buffer.length, index * chunk)
        const partLocal = `${localPath}.part${String(index).padStart(3, '0')}`
        const partPath = `${remotePath}.part${String(index).padStart(3, '0')}`
        writeFileSync(partLocal, buffer)
        await putSftpFile(sftp, partLocal, partPath, { os })
        partPaths.push(partPath)
        if (onProgress) onProgress({ sent: Math.min(size, (index + 1) * chunk), total: size, part: index + 1, parts })
        unlinkSync(partLocal)
        log(`uploaded part ${index + 1}/${parts}`)
      }
      const assembled = await exec(ops.assemble(remotePath, partPaths))
      if (assembled.code !== 0) throw new Error(`assembling uploaded parts failed: ${(assembled.stderr || assembled.stdout).trim()}`)
    } finally {
      closeSync(fd)
    }
  }
  if (expectedSha) {
    const remote = await exec(ops.sha256(remotePath))
    if (remote.code !== 0) throw new Error(`remote hash failed: ${(remote.stderr || remote.stdout).trim()}`)
    const actual = remote.stdout.trim().split(/\s+/)[0].toLowerCase()
    if (actual !== String(expectedSha).toLowerCase()) {
      throw new Error(`uploaded file hash mismatch: local ${expectedSha}, remote ${actual}`)
    }
    log(`remote sha256 verified: ${actual.slice(0, 12)}…`)
  }
}

/** Direct SSH/SFTP to the target — the "no bastion" deployment path. */
export class SshTransport {
  constructor({ host, port = 22, username, password, privateKey, passphrase, agent, chunkSizeMB = 0, log = () => {}, hostTrust = null, readyTimeout = READY_TIMEOUT_MS, os = 'linux' }) {
    Object.assign(this, { host, port, username, password, privateKey, passphrase, agent, chunkSizeMB, log, hostTrust, readyTimeout, os: normalizeOs(os) })
    this.client = null
  }

  get kind() {
    return 'ssh'
  }

  describe() {
    return `${this.username}@${this.host}:${this.port}`
  }

  async connect() {
    this.client = await connectSsh({
      host: this.host,
      port: this.port,
      username: this.username,
      password: this.password,
      privateKey: this.privateKey,
      passphrase: this.passphrase,
      agent: this.agent,
      hostTrust: this.hostTrust,
      readyTimeout: this.readyTimeout,
    })
    return this
  }

  async exec(command, options = {}) {
    if (!this.client) throw new Error('transport is not connected')
    return sshExec(this.client, command, options.timeoutMs)
  }

  async put(localPath, remotePath, expectedSha, onProgress = null) {
    this.lastStagedPath = null
    const sftp = await sshSftp(this.client)
    if (this.chunkSizeMB > 0) {
      await uploadInParts({ sftp, exec: cmd => this.exec(cmd), localPath, remotePath, chunkSizeMB: this.chunkSizeMB, expectedSha, log: this.log, onProgress, os: this.os })
    } else {
      await putSftpFile(sftp, localPath, remotePath, { os: this.os, onProgress })
      if (expectedSha) {
        const ops = remoteOps(this.os)
        const remote = await this.exec(ops.sha256(remotePath))
        if (remote.code !== 0) throw new Error(`remote hash failed: ${(remote.stderr || remote.stdout).trim()}`)
        const actual = remote.stdout.trim().split(/\s+/)[0].toLowerCase()
        if (actual !== String(expectedSha).toLowerCase()) throw new Error(`uploaded file hash mismatch: local ${expectedSha}, remote ${actual}`)
      }
    }
  }

  async close() {
    if (this.client) {
      this.client.end()
      this.client = null
    }
  }
}

/**
 * JumpServer transport: obtain a one-time connection token through the REST
 * API, then log in to KoKo as `JMS-<token id>` with the token value. The SSH
 * connection is a normal ssh2 session, so upload and exec work unchanged.
 */
export class JumpserverTransport {
  /**
   * @param {{api: import('./jumpserver-api.js').JumpServerApi, asset: string, account: string,
   *          koKoPort?: number, chunkSizeMB?: number, uploadRoot?: string, log?: (line: string) => void}} options
   */
  constructor(options) {
    Object.assign(this, { koKoPort: 2222, chunkSizeMB: 0, uploadRoot: '/tmp', log: () => {}, ...options })
    this.client = null
    this.tokenId = null
    this.tokenExpiresAt = 0
  }

  get kind() {
    return 'jumpserver'
  }

  describe() {
    return `${this.api.baseUrl} -> ${this.asset}/${this.account}`
  }

  /** Resolve the asset (id + permitted account) once per transport. */
  async resolveAsset() {
    if (this.assetInfo) return this.assetInfo
    const asset = await this.api.findAsset(this.asset)
    const detail = await this.api.assetDetail(asset.id)
    const accounts = detail.permed_accounts ?? []
    const account = accounts.find(item => item.name === this.account) ?? accounts.find(item => item.username === this.account)
    if (!account) {
      throw new Error(`account "${this.account}" is not permitted on ${detail.name}; permitted: ${accounts.map(item => item.name).join(', ') || '(none)'}`)
    }
    const protocols = (detail.permed_protocols ?? []).map(item => item.name)
    this.assetInfo = { asset, account, protocols, sftpHome: protocols.includes('sftp') ? (detail.permed_protocols.find(item => item.name === 'sftp')?.setting?.sftp_home ?? '/tmp') : null }
    return this.assetInfo
  }

  async connect() {
    const info = await this.resolveAsset()
    const token = await this.api.createConnectionToken({ assetId: info.asset.id, account: info.account.id })
    this.tokenId = token.id
    this.tokenExpiresAt = Date.now() + Math.max(30, (token.expire_time ?? 300) - 15) * 1000
    this.client = await connectSsh({
      host: this.api.host,
      port: this.koKoPort,
      username: `JMS-${token.id}`,
      password: token.value,
    })
    this.log(`connected through ${this.api.baseUrl} to ${info.asset.name} (${info.asset.address}) as ${info.account.name}:${info.account.username}`)
    return this
  }

  async exec(command, options = {}) {
    if (!this.client) throw new Error('transport is not connected')
    return sshExec(this.client, command, options.timeoutMs)
  }

  async put(localPath, remotePath, expectedSha, onProgress = null) {
    const info = await this.resolveAsset()
    const sftp = await sshSftp(this.client)
    // SFTP is chrooted to sftp_home on this instance, so a file can only land
    // under /tmp; the engine moves it into place with a shell command.
    const staged = `${this.uploadRoot}/${basename(remotePath)}`
    this.lastStagedPath = staged
    if (this.chunkSizeMB > 0) {
      await uploadInParts({ sftp, exec: cmd => this.exec(cmd), localPath, remotePath: staged, chunkSizeMB: this.chunkSizeMB, expectedSha, log: this.log, onProgress })
    } else {
      await fastPut(sftp, localPath, staged, onProgress)
    }
    return { staged, sftpHome: info.sftpHome }
  }

  async close() {
    if (this.client) {
      this.client.end()
      this.client = null
    }
  }
}

export { quote }
