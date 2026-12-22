import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { defineTool, expandPick, humanBytes, quote, sha256Text, currentRevision } from '../lib/core.js'
import { csrfFromCookie } from '../lib/jumpserver-api.js'
import { describePlan, pickLatestBackup, rollbackDeployment, runDeployment } from '../lib/engine.js'
import { acceptHost, checkHost, createHostVerifier, fingerprintOf } from '../lib/known-hosts.js'
import { normalizeCredential } from '../lib/runtime.js'
import { createInfraRuntime } from '../lib/runtime.js'
import { connectSsh } from '../lib/transport.js'
import { createCredentialReader, parseCredentialValue, refFor } from '../lib/credentials.js'
import { credential } from '../lib/config.js'
import { describePagePlan, hostOfProfile, isAuthorized, setAuthorized, summarizeRun, toEngineHost, toEngineProfile, validateConfig, workspaceIdForProfile } from '../lib/page-store.js'
import { apply, inject } from '../lib/index.js'
import { createDeployTools } from '../lib/tools.js'
import { assertDeployable, profilesForWorkspace, resolveWorkspace, selectProfile } from '../lib/resolver.js'
import { jumpserverChecks, sshChecks, summarize } from '../lib/preflight.js'
import { registerDeployRoutes } from '../lib/routes.js'

function tempProject() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-deploy-'))
  mkdirSync(join(root, '.dsh'), { recursive: true })
  mkdirSync(join(root, 'target'), { recursive: true })
  return root
}

test('expandPick resolves a literal path and a glob, and ignores other files', () => {
  const root = tempProject()
  writeFileSync(join(root, 'target', 'app.jar'), 'jar')
  writeFileSync(join(root, 'target', 'app-sources.jar'), 'src')
  assert.deepEqual(expandPick(root, 'target/app.jar'), [join(root, 'target', 'app.jar')])
  const globbed = expandPick(root, 'target/app*.jar')
  assert.equal(globbed.length, 2)
  assert.equal(expandPick(root, 'target/missing.jar').length, 0)
})

test('quote survives embedded single quotes', () => {
  assert.equal(quote('a b'), "'a b'")
  assert.equal(quote("it's"), "'it'\\''s'")
})

test('humanBytes switches units', () => {
  assert.equal(humanBytes(999), '999 B')
  assert.equal(humanBytes(322 * 1024 * 1024), '322.0 MB')
})

test('defineTool compiles the parameter subset and marks required fields', () => {
  const tool = defineTool({
    name: 'x',
    description: 'd',
    parameters: {
      project: { type: 'string', required: true },
      dryRun: { type: 'boolean' },
    },
    output: { schema: { type: 'json' }, render: () => [] },
    execute: async () => ({}),
  })
  assert.equal(tool.parameters.type, 'object')
  assert.deepEqual(tool.parameters.required, ['project'])
  assert.equal(tool.parameters.properties.project.type, 'string')
  assert.equal(tool.parameters.properties.dryRun.type, 'boolean')
})

test('sha256Text is stable', () => {
  assert.equal(sha256Text('abc'), sha256Text('abc'))
  assert.notEqual(sha256Text('abc'), sha256Text('abd'))
})

test('currentRevision reports none for a directory without VCS metadata', async () => {
  const root = tempProject()
  const revision = await currentRevision(root)
  assert.equal(revision.vcs, 'none')
  assert.equal(revision.revision, null)
})

test('csrfFromCookie finds the jms_ cookie', () => {
  assert.equal(csrfFromCookie('jms_sessionid=abc; jms_csrftoken=TOKEN123'), 'TOKEN123')
  assert.equal(csrfFromCookie('nothing=1'), '')
})

test('TOFU: unknown host is refused unless accepted, then pinned', () => {
  const store = {}
  const fp = 'SHA256:ABC123'
  assert.equal(checkHost(store, 'h1', 22, fp), 'new')
  let accepted = null
  const v1 = createHostVerifier({ host: 'h1', port: 22, store, acceptNewHost: false, onAccept: () => { accepted = 'yes' } })
  v1.verify(Buffer.from('key'), ok => assert.equal(ok, false))
  assert.match(v1.failure(), /confirm the fingerprint/)
  assert.equal(accepted, null, 'a refused host must not be recorded')

  const store2 = {}
  const v2 = createHostVerifier({ host: 'h1', port: 22, store: store2, acceptNewHost: true })
  v2.verify(Buffer.from('key'), ok => assert.equal(ok, true))
  assert.equal(checkHost(store2, 'h1', 22, fingerprintOf(Buffer.from('key'))), 'match')
})

test('SSH fingerprint hashes raw host-key bytes and formats the SHA-256 digest', () => {
  assert.equal(fingerprintOf(Buffer.from('abc')), 'SHA256:ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0')
})

test('TOFU: a changed host key is always rejected', () => {
  const store = {}
  acceptHost(store, 'h', 22, 'SHA256:OLD')
  const verifier = createHostVerifier({ host: 'h', port: 22, store, acceptNewHost: true })
  verifier.verify('SHA256:NEW', ok => assert.equal(ok, false))
  assert.match(verifier.failure(), /CHANGED/)
  assert.equal(store['h:22'], 'SHA256:OLD', 'the recorded key must survive a mismatch')
})

test('credential shapes normalize to ssh2 fields', () => {
  assert.deepEqual(normalizeCredential('root:s3cret'), { username: 'root', password: 's3cret' })
  assert.deepEqual(normalizeCredential('only-password'), { password: 'only-password' })
  assert.deepEqual(normalizeCredential('{"username":"u","password":"p:a:ss"}'), {
    username: 'u',
    password: 'p:a:ss',
  })
  assert.deepEqual(normalizeCredential({ username: 'u', privateKey: 'KEY', passphrase: 'p' }), {
    username: 'u',
    privateKey: 'KEY',
    passphrase: 'p',
  })
  const key = normalizeCredential('-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----')
  assert.match(key.privateKey, /BEGIN OPENSSH PRIVATE KEY/)
  assert.equal(key.password, undefined)
})

test('transport exports the SSH connector used by host connectivity checks', async () => {
  const transport = await import('../lib/transport.js')
  assert.equal(typeof transport.connectSsh, 'function')
})

test('SSH monitor accepts an unknown host key for first connection', async () => {
  let options
  const runtime = createInfraRuntime({
    infraName: 'page:h1',
    infra: { kind: 'ssh', host: '10.0.0.5' },
    profile: {},
    connectSshImpl: async next => { options = next; return { end() {} } },
    knownHostsLoader: () => ({}),
    knownHostsSaver: () => {},
  })
  await runtime.checkConnectivity({ host: '10.0.0.5', port: 22, username: 'deploy' })
  assert.equal(options.hostTrust.acceptNewHost, true)
})

test('SSH connector persists an auto-accepted fingerprint only after ready', async () => {
  let persisted
  class ReadyClient extends EventEmitter {
    connect(options) {
      options.hostVerifier(Buffer.from('host-key'), accepted => {
        assert.equal(accepted, true)
        this.emit('ready')
      })
    }
    end() {}
  }
  const instance = await connectSsh({
    host: 'host', port: 22, username: 'deploy',
    hostTrust: {
      store: {}, acceptNewHost: true, dirty: false,
      persist: value => { persisted = value },
    },
  }, ReadyClient)
  assert.ok(persisted)
  assert.equal(typeof persisted['host:22'], 'string')
})

test('SSH connector does not persist an auto-accepted fingerprint when authentication fails', async () => {
  let persisted = false
  class RejectedClient extends EventEmitter {
    connect(options) {
      options.hostVerifier(Buffer.from('host-key'), accepted => {
        assert.equal(accepted, true)
        this.emit('error', new Error('authentication failed'))
      })
    }
    end() {}
  }
  await assert.rejects(connectSsh({
    host: 'host', port: 22, username: 'deploy',
    hostTrust: { store: {}, acceptNewHost: true, dirty: false, persist: () => { persisted = true } },
  }, RejectedClient), /authentication failed/)
  assert.equal(persisted, false)
})

test('credential references are namespaced', () => {
  assert.equal(refFor('deploy/test-ssh'), 'DSH_DEPLOY_DEPLOY_TEST_SSH')
  assert.equal(refFor('DSH_DEPLOY_X'), 'DSH_DEPLOY_X')
})

test('missing credential errors do not echo the supplied reference value', () => {
  const supplied = 'not-a-secret-name'
  assert.throws(() => credential(supplied), error => {
    assert.match(error.message, /credential reference is not configured/)
    assert.doesNotMatch(error.message, new RegExp(supplied))
    return true
  })
})

test('stored credential text parses to an object', () => {
  assert.deepEqual(parseCredentialValue('{"username":"u","password":"p"}'), { username: 'u', password: 'p' })
  assert.deepEqual(parseCredentialValue('u:p'), { username: 'u', password: 'p' })
  assert.deepEqual(parseCredentialValue('plain'), { password: 'plain' })
  assert.equal(parseCredentialValue(''), undefined)
})

test('credential reader prefers the host service and falls back to the vault', async () => {
  const service = {
    resolve: async ref => (ref === 'DSH_DEPLOY_A' ? { value: '{"username":"svc","password":"p"}' } : undefined),
    describe: async () => ({ configured: true, writable: true, source: 'store' }),
  }
  const reader = createCredentialReader({ ctx: { get: () => service }, fallback: () => ({ password: 'vault' }) })
  assert.deepEqual(await reader('a'), { username: 'svc', password: 'p' })
  assert.deepEqual(await reader('b'), { password: 'vault' })
  assert.equal(await reader.text('a'), '{"username":"svc","password":"p"}')
  assert.equal((await reader.describe('a')).source, 'store')
})

test('credential reader parses JSON strings stored by the page in the file vault', async () => {
  const stored = '{"username":"deploy","password":"p:a:ss"}'
  const reader = createCredentialReader({ fallback: () => stored })
  assert.deepEqual(await reader('deploy/ssh-h1'), { username: 'deploy', password: 'p:a:ss' })
})

test('page config validation names the broken field', () => {
  const problems = validateConfig({
    hosts: [{ id: 'h1', name: 'demo', kind: 'ssh' }],
    profiles: [{ id: 'p1', name: 'demo-test', hostId: 'nope', artifact: '', remoteDir: '', env: 'x' }],
  })
  assert.ok(problems.some(p => /projectRoot is required/.test(p)))
  assert.ok(problems.some(p => /address is required/.test(p)))
  assert.ok(problems.some(p => /hostId does not reference/.test(p)))
  assert.ok(problems.some(p => /artifact is required/.test(p)))
  assert.ok(problems.some(p => /env must be test or prod/.test(p)))
  assert.equal(validateConfig({ hosts: [], profiles: [], runs: [] }).length, 0)
})

test('envVars must be a plain object of KEY=value', () => {
  const base = {
    hosts: [{ id: 'h1', name: 'demo', kind: 'ssh', host: '10.0.0.1' }],
    profiles: [{ id: 'p1', name: 'p', hostId: 'h1', env: 'test', projectRoot: '/r', artifact: 'a.jar', remoteDir: '/opt' }],
    runs: [],
  }
  assert.equal(validateConfig(base).length, 0)
  assert.equal(validateConfig({ ...base, profiles: [{ ...base.profiles[0], envVars: { JAVA_HOME: '/jdk17' } }] }).length, 0)
  const bad = validateConfig({ ...base, profiles: [{ ...base.profiles[0], envVars: ['JAVA_HOME=/jdk17'] }] })
  assert.ok(bad.some(p => /envVars must be an object/.test(p)))
})

test('a page profile maps to an engine profile with one target', () => {
  const config = {
    hosts: [{ id: 'h1', name: 'demo', kind: 'ssh', host: '10.0.0.9', port: 22, username: 'root', credential: 'demo' }],
    profiles: [{
      id: 'p1', name: 'demo-test', hostId: 'h1', env: 'test', projectRoot: '/repo',
      artifact: 'target/app.jar', remoteDir: '/opt/app', fileName: 'app.jar',
      processKeyword: 'app.jar', build: [{ kind: 'command', run: 'mvn package' }],
    }],
    runs: [],
  }
  const { engineProfile, infra, target } = toEngineProfile(config, 'p1', {})
  assert.equal(infra.kind, 'ssh')
  assert.equal(engineProfile.targets.length, 1)
  assert.equal(target.remoteDir, '/opt/app')
  assert.equal(engineProfile.activate.options.processKeyword, 'app.jar')
  assert.equal(engineProfile.confirm, undefined)
})

test('a host connectivity target refuses TOFU and resolves JumpServer instances', () => {
  const config = { hosts: [
    { id: 'ssh1', name: 'direct', kind: 'ssh', host: '10.0.0.2', acceptNewHost: true },
    { id: 'jms1', name: 'bastion', kind: 'jumpserver', infra: 'office', asset: 'asset-1', account: 'deploy' },
  ] }
  const direct = toEngineHost(config, 'ssh1', {})
  assert.equal(direct.infra.acceptNewHost, false)
  assert.equal(direct.target.host, '10.0.0.2')
  const bastion = toEngineHost(config, 'jms1', { office: { kind: 'jumpserver', baseUrl: 'https://jms' } })
  assert.equal(bastion.target.asset, 'asset-1')
  assert.equal(bastion.target.account, 'deploy')
  assert.throws(() => toEngineHost(config, 'missing', {}), /not found/)
})

test('legacy profile workspace association uses canonicalized path and preserves unlinked profiles', () => {
  const workspaces = [{ id: 'w1', title: 'App', path: 'D:/work/app' }]
  assert.equal(workspaceIdForProfile({ projectRoot: 'D:\\work\\app\\' }, workspaces), 'w1')
  assert.equal(workspaceIdForProfile({ workspaceId: 'w1', projectRoot: 'D:/old/path' }, workspaces), 'w1')
  assert.equal(workspaceIdForProfile({ projectRoot: 'D:/other' }, workspaces), '__unlinked__')
})

test('the page API serves state on /deploy without a live server', async () => {
  const registered = []
  const dispose = registerDeployRoutes({
    ctx: { webServer: { register: spec => { registered.push(spec); return () => { registered.length = 0 } } } },
  })
  assert.equal(registered.length, 1)
  assert.equal(registered[0].kind, 'prefix')
  assert.equal(registered[0].path, '/deploy')

  const res = {
    status: 0,
    body: '',
    writeHead(status) { this.status = status },
    end(body) { this.body = body },
  }
  await registered[0].handler({ method: 'GET', url: '/deploy/state' }, res)
  assert.equal(res.status, 200)
  const payload = JSON.parse(res.body)
  assert.ok(Array.isArray(payload.hosts))
  assert.ok(Array.isArray(payload.profiles))
  assert.ok(Array.isArray(payload.runs))
  assert.ok(Array.isArray(payload.infra))

  const miss = { status: 0, body: '', writeHead(s) { this.status = s }, end(b) { this.body = b } }
  await registered[0].handler({ method: 'GET', url: '/deploy/nope' }, miss)
  assert.equal(miss.status, 404)
  dispose()
  assert.equal(registered.length, 0)
})

test('the page state includes registered workspace identity and path', async () => {
  const registered = []
  const registry = { list: () => [{ id: 'w1', title: 'Workspace One', path: '/work/one' }] }
  const store = {
    load: () => ({ hosts: [], profiles: [{ id: 'p1', name: 'one', projectRoot: '/work/one' }], runs: [] }),
    save: () => {},
  }
  registerDeployRoutes({
    ctx: { get: name => name === 'workspaceRegistry' ? registry : undefined },
    webServer: { register: spec => { registered.push(spec); return () => {} } },
    store,
  })
  const res = { status: 0, body: '', writeHead(status) { this.status = status }, end(body) { this.body = body } }
  await registered[0].handler({ method: 'GET', url: '/deploy/state' }, res)
  const payload = JSON.parse(res.body)
  assert.deepEqual(payload.workspaces, [{ id: 'w1', title: 'Workspace One', path: '/work/one' }])
  assert.equal(payload.profiles[0].workspaceId, 'w1')
})

test('saving page config cannot set authorization, retains it only for unchanged host identity, and ignores submitted runs', async () => {
  const registered = []
  const config = {
    hosts: [{ id: 'h1', name: 'app', kind: 'ssh', host: '10.0.0.5', port: 22, authorized: true }],
    profiles: [{ id: 'p1', name: 'test', hostId: 'h1', env: 'test', projectRoot: '/work/app', artifact: 'a.jar', remoteDir: '/opt' }],
    runs: [{ id: 'trusted-run', profileId: 'p1' }],
  }
  const store = { load: () => config, save: next => Object.assign(config, next) }
  registerDeployRoutes({ ctx: {}, webServer: { register: spec => { registered.push(spec); return () => {} } }, store })
  const put = async body => {
    const res = { status: 0, body: '', writeHead(status) { this.status = status }, end(text) { this.body = text } }
    await registered[0].handler({ method: 'PUT', url: '/deploy/state', on: (event, callback) => {
      if (event === 'data') callback(Buffer.from(JSON.stringify(body)))
      if (event === 'end') callback()
    } }, res)
    return res
  }
  const base = { ...config, hosts: [{ ...config.hosts[0], authorized: false }], runs: [{ id: 'forged-run', profileId: 'p1' }] }
  const unchanged = await put(base)
  assert.equal(unchanged.status, 200)
  assert.equal(config.hosts[0].authorized, true, 'client cannot revoke or alter authorization outside the explicit route')
  assert.deepEqual(config.runs.map(run => run.id), ['trusted-run'], 'client cannot forge deployment history')

  const changedIdentity = await put({ ...base, hosts: [{ ...base.hosts[0], host: '10.0.0.6', authorized: true }] })
  assert.equal(changedIdentity.status, 200)
  assert.equal(config.hosts[0].authorized, false, 'authorization must be revoked when the connection target changes')
})

test('authorized route uses the injected page store', async () => {
  const registered = []
  const config = { hosts: [{ id: 'h1', name: 'app', kind: 'ssh', host: '10.0.0.5' }], profiles: [], runs: [] }
  const store = { load: () => config, save: next => Object.assign(config, next) }
  registerDeployRoutes({ ctx: {}, webServer: { register: spec => { registered.push(spec); return () => {} } }, store })
  const res = { status: 0, body: '', writeHead(status) { this.status = status }, end(text) { this.body = text } }
  await registered[0].handler({ method: 'POST', url: '/deploy/authorized', on: (event, callback) => {
    if (event === 'data') callback(Buffer.from('{"hostId":"h1","authorized":true}'))
    if (event === 'end') callback()
  } }, res)
  assert.equal(res.status, 200)
  assert.equal(config.hosts[0].authorized, true)
})

test('forgetting an SSH fingerprint uses known-host storage without shadowing the config store', async () => {
  const registered = []
  const root = mkdtempSync(join(tmpdir(), 'dsh-deploy-known-hosts-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = root
  mkdirSync(join(root, 'deploy'), { recursive: true })
  writeFileSync(join(root, 'deploy', 'known_hosts.json'), JSON.stringify({ '10.0.0.5:22': 'SHA256:old' }))
  const config = { hosts: [{ id: 'h1', name: 'app', kind: 'ssh', host: '10.0.0.5' }], profiles: [], runs: [] }
  const store = { load: () => config, save: next => Object.assign(config, next) }
  try {
    registerDeployRoutes({ ctx: {}, webServer: { register: spec => { registered.push(spec); return () => {} } }, store })
    const res = { status: 0, body: '', writeHead(status) { this.status = status }, end(text) { this.body = text } }
    await registered[0].handler({ method: 'POST', url: '/deploy/hosts/forget', on: (event, callback) => {
      if (event === 'data') callback(Buffer.from('{"hostId":"h1"}'))
      if (event === 'end') callback()
    } }, res)
    assert.equal(res.status, 200)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('host probe checks connectivity without changing host authorization or trust', async () => {
  const registered = []
  const config = {
    hosts: [{ id: 'h1', name: 'app', kind: 'ssh', host: '10.0.0.5', authorized: false }],
    profiles: [{ id: 'p1', name: 'test', hostId: 'h1', env: 'test', projectRoot: '/work/app', artifact: 'a.jar', remoteDir: '/opt' }],
    runs: [],
  }
  const store = { load: () => config, save: next => Object.assign(config, next) }
  let checked = null
  registerDeployRoutes({
    ctx: {},
    webServer: { register: spec => { registered.push(spec); return () => {} } },
    store,
    infraLoader: () => ({}),
    runtimeFactory: () => ({ checkConnectivity: async target => { checked = target; return { ok: true, checks: [{ name: 'SSH', status: 'ok' }] } } }),
  })
  const res = { status: 0, body: '', writeHead(status) { this.status = status }, end(body) { this.body = body } }
  await registered[0].handler({ method: 'POST', url: '/deploy/hosts/probe', on: (event, callback) => {
    if (event === 'data') callback(Buffer.from('{"hostId":"h1"}'))
    if (event === 'end') callback()
  } }, res)
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.body).ok, true)
  assert.equal(checked.host, '10.0.0.5')
  assert.equal(config.hosts[0].authorized, false)
  assert.equal(config.hosts[0].trusted, undefined)
})

test('host probe turns a missing credential reference into a safe actionable message', async () => {
  const registered = []
  const config = {
    hosts: [{ id: 'h1', name: 'app', kind: 'ssh', host: '10.0.0.5', credential: 'sensitive-old-reference' }],
    profiles: [],
    runs: [],
  }
  registerDeployRoutes({
    ctx: {},
    webServer: { register: spec => { registered.push(spec); return () => {} } },
    store: { load: () => config, save: () => {} },
    infraLoader: () => ({}),
    runtimeFactory: () => ({ checkConnectivity: async () => { throw new Error('credential reference is not configured in D:\\dsh-home\\deploy\\credentials.json') } }),
  })
  const res = { status: 0, body: '', writeHead(status) { this.status = status }, end(text) { this.body = text } }
  await registered[0].handler({ method: 'POST', url: '/deploy/hosts/probe', on: (event, callback) => {
    if (event === 'data') callback(Buffer.from('{"hostId":"h1"}'))
    if (event === 'end') callback()
  } }, res)
  const result = JSON.parse(res.body)
  assert.equal(result.ok, false)
  assert.match(result.error, /编辑配置、输入 SSH 密码/)
  assert.doesNotMatch(res.body, /sensitive-old-reference|credentials\.json/)
})

test('deleting a profile keeps hosts and other history, and rejects active profiles', async () => {
  const registered = []
  const config = {
    hosts: [{ id: 'h1', name: 'app', kind: 'ssh', host: '10.0.0.5' }],
    profiles: [
      { id: 'p1', name: 'one', hostId: 'h1', env: 'test', projectRoot: '/work/one', artifact: 'a.jar', remoteDir: '/opt' },
      { id: 'p2', name: 'two', hostId: 'h1', env: 'test', projectRoot: '/work/two', artifact: 'b.jar', remoteDir: '/opt' },
    ],
    runs: [{ id: 'r1', profileId: 'p1' }, { id: 'r2', profileId: 'p2' }],
  }
  const store = { load: () => config, save: next => Object.assign(config, next) }
  let running = false
  registerDeployRoutes({
    ctx: {},
    webServer: { register: spec => { registered.push(spec); return () => {} } },
    store,
    isProfileRunning: id => running && id === 'p2',
  })
  const request = async id => {
    const res = { status: 0, body: '', writeHead(status) { this.status = status }, end(body) { this.body = body } }
    await registered[0].handler({ method: 'DELETE', url: `/deploy/profiles/${id}` }, res)
    return res
  }
  const deleted = await request('p1')
  assert.equal(deleted.status, 200)
  assert.deepEqual(config.profiles.map(item => item.id), ['p2'])
  assert.deepEqual(config.hosts.map(item => item.id), ['h1'])
  assert.deepEqual(config.runs.map(item => item.id), ['r2'])
  running = true
  const blocked = await request('p2')
  assert.equal(blocked.status, 409)
  assert.deepEqual(config.profiles.map(item => item.id), ['p2'])
})

test('a host must be authorized before its profile can deploy', () => {
  const config = {
    hosts: [{ id: 'h1', name: 'demo', kind: 'ssh', host: '10.0.0.9' }],
    profiles: [{ id: 'p1', name: 'demo-test', hostId: 'h1', env: 'prod', projectRoot: '/repo', artifact: 'target/a.jar', remoteDir: '/opt' }],
    runs: [],
  }
  assert.equal(isAuthorized(config, 'h1'), false)
  assert.equal(hostOfProfile(config, 'p1').id, 'h1')
  const granted = setAuthorized(config, 'h1', true)
  assert.equal(isAuthorized(granted, 'h1'), true)
  assert.equal(config.hosts[0].authorized, undefined, 'authorization must not mutate the input')
  assert.throws(() => setAuthorized(config, 'missing', true), /not found/)
  assert.equal(hostOfProfile(config, 'nope'), null)
})

test('ssh preflight blocks an unpinned host unless TOFU is allowed', () => {
  const strict = summarize(sshChecks({ host: '10.0.0.1', credentialName: 'c', knownHosts: {}, acceptNewHost: false }))
  assert.equal(strict.ok, false)
  assert.ok(strict.failed.includes('主机指纹'))
  const tofu = summarize(sshChecks({ host: '10.0.0.1', credentialName: 'c', knownHosts: {}, acceptNewHost: true }))
  assert.equal(tofu.ok, true)
  assert.ok(tofu.warned.includes('主机指纹'))
  const pinned = summarize(sshChecks({ host: '10.0.0.1', credentialName: 'c', knownHosts: { '10.0.0.1:22': 'SHA256:x' } }))
  assert.equal(pinned.ok, true)
  assert.equal(pinned.warned.length, 0)
})

test('jumpserver preflight fails on a missing account and warns on no sftp', () => {
  const summary = summarize(jumpserverChecks({
    sessionUser: { name: 'u' },
    asset: { name: 'a', address: '1.1.1.1' },
    detail: { permed_accounts: [{ name: 'deploy', username: 'root' }], permed_protocols: [{ name: 'ssh' }] },
    accountName: 'OPS',
  }))
  assert.equal(summary.ok, false)
  assert.ok(summary.failed.includes('系统账号'))
  assert.ok(summary.warned.includes('SFTP 协议'))

  const dead = summarize(jumpserverChecks({ sessionUser: null, asset: null, detail: null, accountName: 'deploy' }))
  assert.ok(dead.failed.includes('堡垒机会话'))
  assert.ok(dead.failed.includes('资产可见'))
})

test('describePagePlan names the host, authorization and target without a server', () => {
  const config = {
    hosts: [{ id: 'h1', name: 'demo', kind: 'ssh', host: '10.0.0.9', port: 22, username: 'root', authorized: false }],
    profiles: [{
      id: 'p1', name: 'demo-test', hostId: 'h1', env: 'prod', projectRoot: '/repo',
      build: [{ kind: 'command', run: 'mvn package' }],
      artifact: 'target/a.jar', remoteDir: '/opt/app', fileName: 'a.jar',
      startCmd: './start.sh', processKeyword: 'a.jar',
    }],
    runs: [],
  }
  const text = describePagePlan(config, 'p1')
  assert.match(text, /demo-test/)
  assert.match(text, /10\.0\.0\.9/)
  assert.match(text, /authorized: no/)
  assert.match(text, /target:\s+\/opt\/app\/a\.jar/)
  assert.match(text, /mvn package/)
  assert.throws(() => describePagePlan(config, 'nope'), /not found/)
})

test('pickLatestBackup chooses the newest timestamp and ignores lookalikes', () => {
  const names = [
    'app.jar.bak.20261216100000',
    'app.jar.bak.20261216120000',
    'app.jar.bak.',
    'other.jar.bak.20261216130000',
    ' app.jar.bak.20261216090000 ',
  ]
  assert.equal(pickLatestBackup(names, 'app.jar'), 'app.jar.bak.20261216120000')
  assert.equal(pickLatestBackup([], 'app.jar'), null)
  assert.equal(pickLatestBackup(['app.jar.bak.'], 'app.jar'), null)
})

test('rollback restores the newest backup and waits for a new pid', async () => {
  const calls = []
  let pids = [100]
  const transport = {
    exec: async command => {
      calls.push(command)
      if (command.includes('ls -1')) return { code: 0, stdout: 'app.jar.bak.20261216100000\napp.jar.bak.20261216120000\n' }
      if (command.startsWith('pgrep')) return { code: 0, stdout: pids.join('\n') }
      if (command.includes('cp -p')) {
        pids = [100, 222]
        return { code: 0, stdout: '' }
      }
      return { code: 0, stdout: '' }
    },
    close: async () => {},
  }
  const summary = await rollbackDeployment({
    profile: {
      targets: [{ asset: '10.0.0.1', remoteDir: '/opt', fileName: 'app.jar', processKeyword: 'app.jar' }],
      activate: { options: { startCmd: './start.sh', pollTimeout: 5 } },
    },
    profileName: 'demo',
    infraRuntime: { build: async () => transport },
  })
  assert.equal(summary.ok, true)
  assert.equal(summary.targets[0].backup, 'app.jar.bak.20261216120000')
  assert.equal(summary.targets[0].pid, 222)
  assert.ok(calls.some(command => command.includes('cp -p')))
})

test('apply registers the four tools and the page API on a stubbed host', () => {
  const tools = []
  const routes = []
  const ctx = {
    tools: { register: tool => { tools.push(tool.name); return () => {} } },
    get: name => (name === 'webServer' ? { register: spec => { routes.push(spec.path); return () => {} } } : undefined),
  }
  apply(ctx)
  assert.deepEqual(tools, ['deploy_targets', 'deploy_plan', 'deploy_run', 'deploy_status'])
  assert.deepEqual(routes, ['/deploy'])
})

test('plugin declares the DSH workspace registry dependency', () => {
  assert.ok(inject.includes('workspaceRegistry'))
})

test('plugin declares the DSH credentials service so SSH references resolve through the credential store', () => {
  assert.ok(inject.includes('credentials'))
})

test('page credential save stores secret separately and never persists it in page config', async () => {
  const registered = []
  const config = { hosts: [], profiles: [], runs: [] }
  const savedCredentials = []
  const store = { load: () => config, save: next => Object.assign(config, next) }
  registerDeployRoutes({
    ctx: {},
    webServer: { register: spec => { registered.push(spec); return () => {} } },
    store,
    credentialWriter: async (name, value) => savedCredentials.push({ name, value }),
  })
  const res = { status: 0, body: '', writeHead(status) { this.status = status }, end(text) { this.body = text } }
  const body = {
    hosts: [{ id: 'h1', name: 'app', kind: 'ssh', host: '10.0.0.5', username: 'deploy', credential: 'legacy-misentered-value', password: 'secret-value' }],
    profiles: [],
    runs: [],
  }
  await registered[0].handler({ method: 'PUT', url: '/deploy/state', on: (event, callback) => {
    if (event === 'data') callback(Buffer.from(JSON.stringify(body)))
    if (event === 'end') callback()
  } }, res)
  assert.equal(res.status, 200)
  assert.equal(config.hosts[0].password, undefined)
  assert.equal(savedCredentials.length, 1)
  assert.equal(savedCredentials[0].name, 'deploy/ssh-h1')
  assert.equal(config.hosts[0].credential, 'deploy/ssh-h1')
  assert.deepEqual(JSON.parse(savedCredentials[0].value), { username: 'deploy', password: 'secret-value' })
  assert.doesNotMatch(res.body, /secret-value/)
})

test('saving an existing SSH host with blank password keeps its credential reference', async () => {
  const registered = []
  const config = {
    hosts: [{ id: 'h1', name: 'app', kind: 'ssh', host: '10.0.0.5', username: 'deploy', credential: 'deploy/ssh-h1' }],
    profiles: [],
    runs: [],
  }
  let writes = 0
  const store = { load: () => config, save: next => Object.assign(config, next) }
  registerDeployRoutes({
    ctx: {},
    webServer: { register: spec => { registered.push(spec); return () => {} } },
    store,
    credentialWriter: async () => { writes += 1 },
  })
  const res = { status: 0, body: '', writeHead(status) { this.status = status }, end(text) { this.body = text } }
  const body = { ...config, hosts: [{ ...config.hosts[0], password: '' }] }
  await registered[0].handler({ method: 'PUT', url: '/deploy/state', on: (event, callback) => {
    if (event === 'data') callback(Buffer.from(JSON.stringify(body)))
    if (event === 'end') callback()
  } }, res)
  assert.equal(res.status, 200)
  assert.equal(config.hosts[0].credential, 'deploy/ssh-h1')
  assert.equal(writes, 0)
})

test('apply survives a host without a web server', () => {
  const ctx = {
    tools: { register: () => () => {} },
    get: () => {
      throw new Error('cannot get property "webServer" without inject')
    },
  }
  assert.doesNotThrow(() => apply(ctx))
})

test('summarizeRun keeps the facts a detail panel needs', () => {
  const detail = summarizeRun({
    id: 'r1', kind: 'deploy', profileName: 'demo', ok: false, failedAt: 'upload',
    durationMs: 125000, startedAt: 't0', finishedAt: 't1',
    artifact: { file: 'target/a.jar', bytes: 10, sha256: 'abc' },
    stages: [{ name: 'build', status: 'ok' }, { name: 'upload', status: 'failed', error: 'socket' }],
    targets: [{ target: '10.0.0.1', status: 'failed', error: 'socket' }],
  })
  assert.equal(detail.durationSeconds, 125)
  assert.equal(detail.failedAt, 'upload')
  assert.equal(detail.stages[1].error, 'socket')
  assert.equal(detail.artifact.sha256, 'abc')
  assert.equal(summarizeRun(null), null)
})

test('describePlan lists build, artifact and targets without touching anything', () => {
  const project = tempProject()
  const text = describePlan({
    project,
    profile: {
      infra: 'x',
      build: [{ kind: 'command', run: 'mvn clean package -DskipTests' }],
      artifact: { pick: ['target/app.jar'] },
      targets: [{ asset: '10.0.0.1', account: 'deploy', remoteDir: '/opt/app', fileName: 'app.jar' }],
      activate: { kind: 'nohup', options: { startCmd: './start.sh' } },
    },
    infra: { kind: 'jumpserver', baseUrl: 'https://jms' },
    artifact: null,
  })
  assert.match(text, /mvn clean package/)
  assert.match(text, /10\.0\.0\.1/)
  assert.match(text, /no build steps|mvn/)
})

test('runDeployment dry-run builds nothing and skips every target', async () => {
  const root = tempProject()
  writeFileSync(join(root, 'target', 'app.jar'), 'jar-bytes')
  const summary = await runDeployment({
    projectRoot: root,
    profileName: 'test',
    profile: {
      infra: 'fake',
      build: [],
      artifact: { pick: ['target/app.jar'] },
      targets: [{ asset: '10.0.0.1', remoteDir: '/opt/app', fileName: 'app.jar' }],
      activate: { kind: 'nohup', options: { startCmd: './start.sh' } },
    },
    infraRuntime: { kind: 'fake', label: 'fake', build: async () => { throw new Error('must not connect in dry-run') } },
    dryRun: true,
  })
  assert.equal(summary.ok, true)
  assert.equal(summary.dryRun, true)
  assert.equal(summary.targets[0].status, 'skipped (dry-run)')
  assert.ok(summary.artifact.sha256.length === 64)
  assert.ok(existsSync(join(root, '.dsh', 'deploy-runs', `${summary.runId}-manifest.json`)))
})

test('runDeployment refuses a production profile without confirmation', async () => {
  const root = tempProject()
  writeFileSync(join(root, 'target', 'app.jar'), 'jar')
  const summary = await runDeployment({
    projectRoot: root,
    profileName: 'prod',
    profile: {
      infra: 'fake',
      confirm: { prod: true },
      build: [],
      artifact: { pick: ['target/app.jar'] },
      targets: [],
    },
    infraRuntime: { kind: 'fake', label: 'fake', build: async () => ({}) },
  })
  assert.equal(summary.ok, false)
  assert.match(summary.error, /production/)
})

test('runDeployment stops the run when a target fails', async () => {
  const root = tempProject()
  writeFileSync(join(root, 'target', 'app.jar'), 'jar')
  const transports = []
  const summary = await runDeployment({
    projectRoot: root,
    profileName: 'test',
    profile: {
      infra: 'fake',
      build: [],
      artifact: { pick: ['target/app.jar'] },
      targets: [
        { asset: '10.0.0.1', remoteDir: '/opt/app', fileName: 'app.jar', processKeyword: 'app.jar' },
        { asset: '10.0.0.2', remoteDir: '/opt/app', fileName: 'app.jar', processKeyword: 'app.jar' },
      ],
      activate: { kind: 'nohup', options: { startCmd: './start.sh', pollTimeout: 1 } },
    },
    infraRuntime: {
      kind: 'fake',
      label: 'fake',
      async build(target) {
        const transport = {
          exec: async command => {
            if (command.startsWith('pgrep')) return { code: 0, stdout: '4242\n', stderr: '' }
            return { code: 0, stdout: '', stderr: '' }
          },
          put: async () => { throw new Error('upload exploded') },
          close: async () => {},
        }
        transports.push(target)
        return transport
      },
    },
  })
  assert.equal(summary.ok, false)
  assert.equal(summary.targets.length, 1, 'the second target must not be attempted')
  assert.equal(summary.targets[0].status, 'failed')
  assert.match(summary.targets[0].error, /upload exploded/)
  assert.equal(transports.length, 1)
})

// --- one-click workspace resolution ---------------------------------------

function pageFixture() {
  const root = tempProject()
  writeFileSync(join(root, 'target', 'app.jar'), 'jar-bytes')
  const other = tempProject()
  const workspaces = [
    { id: 'w1', title: 'Demo App', path: root, sessionIds: ['s1'] },
    { id: 'w2', title: 'Other App', path: other, sessionIds: ['s2'] },
  ]
  const base = {
    projectRoot: root, artifact: 'target/app.jar', remoteDir: '/opt/app',
    fileName: 'app.jar', processKeyword: 'app.jar', build: [],
  }
  const config = {
    hosts: [{ id: 'h1', name: 'demo-host', kind: 'ssh', host: '10.0.0.9', username: 'root', credential: 'demo', authorized: true }],
    profiles: [
      { ...base, id: 'p-test', name: 'demo-test', hostId: 'h1', env: 'test' },
      { ...base, id: 'p-prod', name: 'demo-prod', hostId: 'h1', env: 'prod' },
      { ...base, id: 'p-other', name: 'other-test', hostId: 'h1', env: 'test', projectRoot: other },
      { ...base, id: 'p-cross', name: 'cross-test', hostId: 'h1', env: 'test', workspaceId: 'w2' },
      { ...base, id: 'p-unlinked', name: 'unlinked-test', hostId: 'h1', env: 'test', projectRoot: join(tmpdir(), 'no-such-workspace-dir') },
    ],
    runs: [],
  }
  return { root, other, workspaces, config }
}

function fakeCtx(workspaces) {
  return {
    get: name => (name === 'workspaceRegistry' ? { list: () => workspaces } : undefined),
  }
}

test('resolveWorkspace uses session membership first and explicit project as an override', () => {
  const { workspaces, root } = pageFixture()
  assert.deepEqual(resolveWorkspace({ workspaces, sessionId: 's2' }), { id: 'w2', title: 'Other App', path: workspaces[1].path })
  assert.equal(resolveWorkspace({ workspaces, sessionId: 's1' }).id, 'w1')
  assert.equal(resolveWorkspace({ workspaces, sessionId: 's1', project: root }).id, 'w1')
  assert.equal(resolveWorkspace({ workspaces, project: 'D:\\some\\unregistered' }).id, null)
  assert.throws(() => resolveWorkspace({ workspaces, sessionId: 'unknown' }), /无法确定当前会话所属工作区/)
  assert.throws(() => resolveWorkspace({ workspaces }), /缺少会话上下文/)
})

test('profilesForWorkspace binds by workspaceId with projectRoot fallback and drops unlinked profiles', () => {
  const { workspaces, config } = pageFixture()
  const w1 = resolveWorkspace({ workspaces, sessionId: 's1' })
  const w2 = resolveWorkspace({ workspaces, sessionId: 's2' })
  assert.deepEqual(profilesForWorkspace(config, workspaces, w1).map(p => p.id).sort(), ['p-prod', 'p-test'])
  assert.deepEqual(profilesForWorkspace(config, workspaces, w2).map(p => p.id).sort(), ['p-cross', 'p-other'])
})

test('selectProfile defaults to test, isolates workspaces and fails closed on missing or ambiguous profiles', () => {
  const { workspaces, config } = pageFixture()
  const w1 = resolveWorkspace({ workspaces, sessionId: 's1' })
  const selected = selectProfile({ config, workspaces, workspace: w1 })
  assert.equal(selected.profile.id, 'p-test')
  assert.equal(selected.env, 'test')

  const prod = selectProfile({ config, workspaces, workspace: w1, env: 'prod' })
  assert.equal(prod.profile.id, 'p-prod')

  assert.throws(() => selectProfile({ config, workspaces, workspace: w1, env: 'staging' }), /env must be "test" or "prod"/)
  assert.throws(() => selectProfile({ config, workspaces, workspace: w1, profile: 'p-other' }), /没有名为 "p-other"/)
  assert.throws(() => selectProfile({ config, workspaces, workspace: w1, env: 'prod', profile: 'p-test' }), /属于 test 环境.*不一致/)

  // Two test profiles for the same workspace: never pick the first.
  const ambiguous = { ...config, profiles: [...config.profiles, { ...config.profiles[0], id: 'p-test-2', name: 'demo-test-2' }] }
  assert.throws(() => selectProfile({ config: ambiguous, workspaces, workspace: w1 }), /多个部署配置.*p-test.*p-test-2/s)

  // A workspace with only a prod profile must not borrow a test profile.
  const prodOnly = { ...config, profiles: config.profiles.filter(p => p.id !== 'p-test' && p.id !== 'p-test-2') }
  assert.throws(() => selectProfile({ config: prodOnly, workspaces, workspace: w1 }), /没有 test 环境的一键部署配置/)

  // A workspace with no profiles at all.
  const empty = { ...config, profiles: [] }
  assert.throws(() => selectProfile({ config: empty, workspaces, workspace: w1 }), /还没有任何部署配置/)
})

test('assertDeployable enforces host authorization and explicit production confirmation', () => {
  const { config } = pageFixture()
  const testProfile = config.profiles.find(p => p.id === 'p-test')
  const prodProfile = config.profiles.find(p => p.id === 'p-prod')
  assert.equal(assertDeployable(config, testProfile).id, 'h1')
  assert.throws(() => assertDeployable(config, prodProfile), /生产环境/)
  assert.equal(assertDeployable(config, prodProfile, { confirm: 'prod' }).id, 'h1')
  const unauthorized = { ...config, hosts: [{ ...config.hosts[0], authorized: false }] }
  assert.throws(() => assertDeployable(unauthorized, testProfile), /尚未授权部署/)
})

test('deploy_targets lists only the current workspace profiles with env and authorization', async () => {
  const { workspaces, config } = pageFixture()
  const [targets] = createDeployTools({ ctx: fakeCtx(workspaces), store: { load: () => config, save: () => {} } })
  const value = await targets.execute({}, { sessionId: 's1' })
  assert.equal(value.workspace.id, 'w1')
  assert.deepEqual(value.profiles.map(p => p.id).sort(), ['p-prod', 'p-test'])
  assert.ok(value.profiles.every(p => p.authorized === true && p.hostName === 'demo-host'))
  const text = targets.output.render({}, value)[0].text
  assert.match(text, /Demo App \[w1\]/)
  assert.match(text, /\[test\] p-test\s+demo-test/)
})

test('deploy_plan resolves the workspace profile without any project config file', async () => {
  const { workspaces, config } = pageFixture()
  const [, plan] = createDeployTools({ ctx: fakeCtx(workspaces), store: { load: () => config, save: () => {} } })
  const value = await plan.execute({}, { sessionId: 's1' })
  assert.equal(value.profileId, 'p-test')
  assert.equal(value.env, 'test')
  assert.match(value.text, /Demo App \[w1\]/)
  assert.match(value.text, /demo-test/)
  assert.match(value.text, /10\.0\.0\.9/)
})

test('deploy_run one-click dry-run uses the workspace test profile and records the run', async () => {
  const { workspaces, config } = pageFixture()
  const store = { load: () => config, save: next => Object.assign(config, next) }
  const tools = createDeployTools({ ctx: fakeCtx(workspaces), store, infraLoader: () => ({}), runtimeFactory: () => ({}) })
  const run = tools.find(t => t.name === 'deploy_run')
  const value = await run.execute({ dryRun: true }, { sessionId: 's1' })
  assert.equal(value.ok, true)
  assert.equal(value.profileId, 'p-test')
  assert.equal(value.env, 'test')
  assert.equal(value.workspace.id, 'w1')
  assert.equal(value.artifact.sha256.length, 64)
  assert.equal(config.runs.length, 1, 'the run is appended to the page history')
  assert.equal(config.runs[0].profileId, 'p-test')
  assert.match(run.output.render({}, value)[0].text, /env=test OK/)
})

test('deploy_run refuses prod without confirm, unauthorized hosts and ambiguous workspace configs', async () => {
  const { workspaces, config } = pageFixture()
  const store = { load: () => config, save: next => Object.assign(config, next) }
  const tools = createDeployTools({ ctx: fakeCtx(workspaces), store, infraLoader: () => ({}), runtimeFactory: () => ({}) })
  const run = tools.find(t => t.name === 'deploy_run')

  await assert.rejects(run.execute({ env: 'prod', dryRun: true }, { sessionId: 's1' }), /生产环境/)
  assert.equal(config.runs.length, 0, 'a refused run leaves no history')

  const value = await run.execute({ env: 'prod', confirm: 'prod', dryRun: true }, { sessionId: 's1' })
  assert.equal(value.ok, true)
  assert.equal(value.profileId, 'p-prod')

  config.hosts[0].authorized = false
  await assert.rejects(run.execute({ dryRun: true }, { sessionId: 's1' }), /尚未授权部署/)
  config.hosts[0].authorized = true

  config.profiles.push({ ...config.profiles[0], id: 'p-test-2', name: 'demo-test-2' })
  await assert.rejects(run.execute({ dryRun: true }, { sessionId: 's1' }), /多个部署配置/)
  await assert.rejects(run.execute({ dryRun: true }, { sessionId: 'unknown' }), /无法确定当前会话所属工作区/)
})
