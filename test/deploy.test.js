import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { defineTool, expandPick, humanBytes, quote, sha256Text, currentRevision } from '../lib/core.js'
import { csrfFromCookie } from '../lib/jumpserver-api.js'
import { describePlan, pickLatestBackup, rollbackDeployment, runDeployment } from '../lib/engine.js'
import { acceptHost, checkHost, createHostVerifier, fingerprintOf } from '../lib/known-hosts.js'
import { normalizeCredential } from '../lib/runtime.js'
import { createCredentialReader, parseCredentialValue, refFor } from '../lib/credentials.js'
import { describePagePlan, hostOfProfile, isAuthorized, setAuthorized, summarizeRun, toEngineProfile, validateConfig } from '../lib/page-store.js'
import { apply } from '../lib/index.js'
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
  assert.deepEqual(normalizeCredential({ username: 'u', privateKey: 'KEY', passphrase: 'p' }), {
    username: 'u',
    privateKey: 'KEY',
    passphrase: 'p',
  })
  const key = normalizeCredential('-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----')
  assert.match(key.privateKey, /BEGIN OPENSSH PRIVATE KEY/)
  assert.equal(key.password, undefined)
})

test('credential references are namespaced', () => {
  assert.equal(refFor('deploy/test-ssh'), 'DSH_DEPLOY_DEPLOY_TEST_SSH')
  assert.equal(refFor('DSH_DEPLOY_X'), 'DSH_DEPLOY_X')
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
