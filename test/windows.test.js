import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import http from 'node:http'
import net from 'node:net'

import { normalizeOs, powershellCommand, putSftpFile, remoteOps, toSftpPath } from '../lib/remote.js'
import { pickLatestBackup, rollbackDeployment, runDeployment } from '../lib/engine.js'
import { toEngineHost, toEngineProfile, validateConfig } from '../lib/page-store.js'

const isWindows = process.platform === 'win32'

function tempDir(prefix = 'dsh-deploy-win-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function runCommand(command) {
  return spawnSync(command, {
    shell: true,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
    maxBuffer: 8 * 1024 * 1024,
  })
}

function runCommandAsync(command) {
  return new Promise((done, fail) => {
    const child = spawn(command, { shell: true, windowsHide: true })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      fail(new Error(`command timed out: ${command}`))
    }, 30000)
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })
    child.on('error', error => { clearTimeout(timer); fail(error) })
    child.on('close', status => { clearTimeout(timer); done({ status, stdout, stderr }) })
  })
}

function decodePowershell(command) {
  const match = /-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(command)
  assert.ok(match, `expected an encoded PowerShell command, got: ${command}`)
  return Buffer.from(match[1], 'base64').toString('utf16le')
}

function wait(ms) {
  return new Promise(done => setTimeout(done, ms))
}

function killMarkerProcesses(win, keyword) {
  for (const pid of win.parsePids(runCommand(win.pids(keyword)).stdout)) {
    try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
  }
}

test('Windows hosts validate as SSH direct and reject unsupported os or script types', () => {
  const base = {
    hosts: [{ id: 'h1', name: 'win-app', kind: 'ssh', host: '10.0.0.20', os: 'windows', username: 'deploy' }],
    profiles: [{
      id: 'p1', name: 'win-app-test', hostId: 'h1', env: 'test', projectRoot: 'C:/repo',
      artifact: 'dist/app.zip', remoteDir: 'C:\\apps\\demo', fileName: 'app.zip', startCmd: 'deploy.ps1',
    }],
    runs: [],
  }
  assert.deepEqual(validateConfig(base), [])

  const badOs = validateConfig({ ...base, hosts: [{ ...base.hosts[0], os: 'darwin' }] })
  assert.ok(badOs.some(problem => /os must be linux or windows/.test(problem)), badOs.join('; '))

  const jmsWindows = validateConfig({ ...base, hosts: [{ id: 'h1', name: 'win-app', kind: 'jumpserver', os: 'windows', infra: 'jms', asset: 'a', account: 'deploy' }] })
  assert.ok(jmsWindows.some(problem => /Windows hosts require SSH direct/.test(problem)), jmsWindows.join('; '))

  const badScript = validateConfig({ ...base, profiles: [{ ...base.profiles[0], startCmd: 'deploy.sh' }] })
  assert.ok(badScript.some(problem => /\.ps1, \.bat or \.cmd/.test(problem)), badScript.join('; '))
})

test('a Windows page host maps os through the engine profile and connectivity target', () => {
  const config = {
    hosts: [{ id: 'h1', name: 'win-app', kind: 'ssh', host: '10.0.0.20', port: 22, username: 'deploy', credential: 'demo', os: 'windows' }],
    profiles: [{
      id: 'p1', name: 'win-app-test', hostId: 'h1', env: 'test', projectRoot: 'C:/repo',
      artifact: 'dist/app.zip', remoteDir: 'C:\\apps\\demo', fileName: 'app.zip',
      processKeyword: 'app.exe', build: [],
    }],
    runs: [],
  }
  const { engineProfile, infra, target } = toEngineProfile(config, 'p1', {})
  assert.equal(infra.os, 'windows')
  assert.equal(target.os, 'windows')
  assert.equal(engineProfile.targets[0].os, 'windows')
  assert.equal(engineProfile.activate.options.startCmd, 'start.bat')

  const direct = toEngineHost(config, 'h1', {})
  assert.equal(direct.infra.os, 'windows')
  assert.equal(direct.target.os, 'windows')
})

test('remote path helpers normalise os and convert Windows paths for SFTP', () => {
  assert.equal(normalizeOs(undefined), 'linux')
  assert.equal(normalizeOs('linux'), 'linux')
  assert.equal(normalizeOs('windows'), 'windows')
  assert.throws(() => normalizeOs('macos'), /unsupported operating system/)

  const win = remoteOps('windows')
  assert.equal(win.join('C:\\apps\\demo', 'app.jar'), 'C:\\apps\\demo\\app.jar')
  assert.equal(win.join('C:/apps/demo/', 'sub/app.jar'), 'C:\\apps\\demo\\sub\\app.jar')
  assert.equal(win.basename('C:\\apps\\demo\\app.jar'), 'app.jar')
  assert.equal(toSftpPath('windows', 'C:\\apps\\demo\\app.jar'), '/C:/apps/demo/app.jar')
  assert.equal(toSftpPath('linux', '/opt/app/app.jar'), '/opt/app/app.jar')
})

test('Linux remote ops keep the POSIX commands the engine already relied on', () => {
  const linux = remoteOps('linux')
  assert.equal(linux.precheckDir('/opt/app'), "mkdir -p '/opt/app' && test -d '/opt/app'")
  assert.equal(linux.start('/opt/app', './start.sh'), "cd '/opt/app' && ./start.sh")
  assert.equal(linux.pids('app.jar'), "pgrep -f 'app.jar' || true")
  assert.deepEqual(linux.parsePids('101\n202\n'), [101, 202])
})

test('Windows remote ops emit encoded PowerShell and reject non-script start commands', () => {
  const command = powershellCommand('Write-Output "ok"')
  assert.match(command, /^powershell\.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand [A-Za-z0-9+/=]+$/)
  assert.equal(decodePowershell(command), 'Write-Output "ok"')

  const win = remoteOps('windows')
  assert.throws(() => win.start('C:\\apps\\demo', 'deploy.sh'), /\.ps1, \.bat or \.cmd/)
  assert.throws(() => win.start('C:\\apps\\demo', 'rm -rf /'), /\.ps1, \.bat or \.cmd/)
  assert.equal(win.defaultStartCmd, 'start.bat')

  const script = decodePowershell(win.pids("app.jar'; Write-Output hacked; #"))
  assert.match(script, /Win32_Process/)
  assert.match(script, /\$PID/)
  assert.match(script, /ParentProcessId/)
  assert.doesNotMatch(script, /Write-Output hacked/)

  const start = decodePowershell(win.start('C:\\apps\\demo dir', 'deploy.ps1'))
  assert.match(start, /Set-Location/)
  assert.match(start, /-File/)
  const bat = decodePowershell(win.start('C:\\apps\\demo dir', 'deploy.cmd'))
  assert.match(bat, /&\s+\(/)
  assert.match(bat, /LASTEXITCODE/)
})

test('Windows SFTP uploads prefer /C:/ paths and fall back to drive paths for older servers', async () => {
  const calls = []
  const sftp = {
    fastPut(local, remote, options, callback) {
      const done = typeof options === 'function' ? options : callback
      calls.push(remote)
      queueMicrotask(() => {
        if (calls.length === 1) {
          const error = new Error('no such file')
          error.code = 2
          done(error)
        } else {
          done(null)
        }
      })
    },
  }
  await putSftpFile(sftp, 'local.bin', 'C:\\apps\\demo\\app.jar', { os: 'windows' })
  assert.deepEqual(calls, ['/C:/apps/demo/app.jar', 'C:/apps/demo/app.jar'])

  const linuxCalls = []
  const failing = {
    fastPut(local, remote, options, callback) {
      const done = typeof options === 'function' ? options : callback
      linuxCalls.push(remote)
      queueMicrotask(() => {
        const error = new Error('no such file')
        error.code = 2
        done(error)
      })
    },
  }
  await assert.rejects(putSftpFile(failing, 'local.bin', '/opt/app/app.jar', { os: 'linux' }), /no such file/)
  assert.deepEqual(linuxCalls, ['/opt/app/app.jar'])
})

test('Windows assemble commands stay under the Windows command-line limit for many parts', () => {
  const win = remoteOps('windows')
  const remotePath = 'C:\\apps\\demo\\app.jar.uploading'
  const parts = Array.from({ length: 60 }, (_, index) => `${remotePath}.part${String(index).padStart(3, '0')}`)
  const command = win.assemble(remotePath, parts)
  assert.ok(command.length < 4000, `assemble command is ${command.length} chars`)
  const script = decodePowershell(command)
  assert.match(script, /\.part/)
  assert.match(script, /60/)
})

test('Windows PowerShell commands create, back up, hash, assemble, restore and start files', { skip: !isWindows }, () => {
  const win = remoteOps('windows')
  const root = tempDir("dsh deploy o'brien ")
  const dir = join(root, 'remote dir')
  const file = join(dir, 'app.jar')
  try {
    let result = runCommand(win.precheckDir(dir))
    assert.equal(result.status, 0, result.stderr)
    assert.ok(existsSync(dir))

    writeFileSync(file, Buffer.from('old-bytes'))
    result = runCommand(win.backup(dir, 'app.jar'))
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /backed-up/)
    const backups = readdirSync(dir).filter(name => name.startsWith('app.jar.bak.'))
    assert.equal(backups.length, 1)
    assert.deepEqual(readFileSync(join(dir, backups[0])), Buffer.from('old-bytes'))

    const expectedSha = createHash('sha256').update('old-bytes').digest('hex')
    result = runCommand(win.sha256(file))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim().toLowerCase(), expectedSha)

    const staged = join(dir, 'app.jar.uploading')
    copyFileSync(file, staged)
    writeFileSync(file, Buffer.from('new-bytes'))
    result = runCommand(win.moveIntoPlace(staged, file))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(file, 'utf8'), 'old-bytes')
    assert.equal(existsSync(staged), false)

    const p0 = join(dir, 'blob.bin.part000')
    const p1 = join(dir, 'blob.bin.part001')
    writeFileSync(p0, Buffer.from([0, 1, 2, 255]))
    writeFileSync(p1, Buffer.from([9, 8, 7]))
    result = runCommand(win.assemble(join(dir, 'blob.bin'), [p0, p1]))
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(readFileSync(join(dir, 'blob.bin')), Buffer.from([0, 1, 2, 255, 9, 8, 7]))
    assert.equal(existsSync(p0), false)
    assert.equal(existsSync(p1), false)

    writeFileSync(join(dir, 'db.bin'), Buffer.from('replaced'))
    writeFileSync(join(dir, 'db.bin.bak.20000101000000'), Buffer.from('older'))
    writeFileSync(join(dir, 'db.bin.bak.20000102000000'), Buffer.from('newest'))
    const listed = runCommand(win.listBackups(dir, 'db.bin'))
    assert.equal(listed.status, 0, listed.stderr)
    assert.equal(pickLatestBackup(listed.stdout.split(/\r?\n/), 'db.bin'), 'db.bin.bak.20000102000000')
    result = runCommand(win.restore(dir, 'db.bin.bak.20000102000000', 'db.bin'))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(join(dir, 'db.bin'), 'utf8'), 'newest')

    writeFileSync(join(dir, 'ok.ps1'), "Set-Content -LiteralPath (Join-Path $PSScriptRoot 'ps-ok.txt') -Value 'ok'\nexit 0\n")
    result = runCommand(win.start(dir, 'ok.ps1'))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(join(dir, 'ps-ok.txt'), 'utf8').trim(), 'ok')

    writeFileSync(join(dir, 'fail.ps1'), 'exit 7\n')
    result = runCommand(win.start(dir, '.\\fail.ps1'))
    assert.equal(result.status, 7, result.stderr)

    writeFileSync(join(dir, 'fail.cmd'), '@echo off\r\n> "%~dp0cmd-ok.txt" echo ran\r\nexit /b 3\r\n')
    result = runCommand(win.start(dir, 'fail.cmd'))
    assert.equal(result.status, 3, result.stderr)
    assert.equal(readFileSync(join(dir, 'cmd-ok.txt'), 'utf8').trim(), 'ran')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Windows process, port and HTTP probes run against real local targets', { skip: !isWindows }, async () => {
  const win = remoteOps('windows')
  const marker = `dsh-deploy-marker-${process.pid}-${Date.now()}`
  const child = spawn(process.execPath, ['-e', 'setTimeout(function () {}, 30000)', marker], { stdio: 'ignore', windowsHide: true })
  const server = http.createServer((req, res) => {
    res.writeHead(req.url === '/health' ? 200 : 404, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  try {
    await new Promise(done => child.once('spawn', done))
    let pids = []
    for (let attempt = 0; attempt < 10 && !pids.includes(child.pid); attempt += 1) {
      const result = runCommand(win.pids(marker))
      assert.equal(result.status, 0, result.stderr)
      pids = win.parsePids(result.stdout)
      if (!pids.includes(child.pid)) await wait(200)
    }
    assert.ok(pids.includes(child.pid), `expected pid ${child.pid} in ${JSON.stringify(pids)}`)
    const absent = runCommand(win.pids(`${marker}-absent`))
    assert.equal(absent.status, 0, absent.stderr)
    assert.deepEqual(win.parsePids(absent.stdout), [])
    child.kill()

    await new Promise(done => server.listen(0, '127.0.0.1', done))
    const port = server.address().port
    assert.equal(runCommand(win.portProbe(port)).status, 0)
    assert.equal((await runCommandAsync(win.httpProbe(`http://127.0.0.1:${port}/health`))).status, 0)
    assert.notEqual((await runCommandAsync(win.httpProbe(`http://127.0.0.1:${port}/missing`))).status, 0)
    await new Promise(done => server.close(done))

    const closedPort = await new Promise((done, fail) => {
      const probe = net.createServer()
      probe.once('error', fail)
      probe.listen(0, '127.0.0.1', () => {
        const chosen = probe.address().port
        probe.close(() => done(chosen))
      })
    })
    assert.notEqual(runCommand(win.portProbe(closedPort)).status, 0)
  } finally {
    if (child.exitCode === null) child.kill()
    await new Promise(done => server.close(done))
  }
})

// A transport that runs the generated PowerShell locally and emulates SFTP by
// copying files. This exercises the full Windows deploy pipeline without a server.
function localWindowsTransport() {
  return {
    async exec(command) {
      const result = runCommand(command)
      return { code: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
    },
    async put(localPath, remotePath) {
      copyFileSync(localPath, remotePath)
    },
    async close() {},
  }
}

test('runDeployment on Windows uses PowerShell, stages the upload, starts the script and verifies a new pid', { skip: !isWindows }, async () => {
  const win = remoteOps('windows')
  const root = tempDir('dsh-deploy-win-engine-')
  const remoteDir = join(root, "remote o'brien")
  const keyword = `dshdeploy-engine-${process.pid}-${Date.now()}`
  try {
    mkdirSync(join(root, 'dist'), { recursive: true })
    writeFileSync(join(root, 'dist', 'app.jar'), 'new-artifact-bytes')
    mkdirSync(remoteDir, { recursive: true })
    writeFileSync(join(remoteDir, 'app.jar'), 'old-artifact-bytes')
    writeFileSync(join(remoteDir, 'sleeper.js'), 'setTimeout(function () {}, 60000)\n')
    writeFileSync(join(remoteDir, 'start.ps1'), [
      "$ErrorActionPreference = 'Stop'",
      "Set-Content -LiteralPath (Join-Path $PSScriptRoot 'started.txt') -Value 'started'",
      "Start-Process -FilePath (Get-Command node.exe).Source -ArgumentList @('sleeper.js', '" + keyword + "') -WorkingDirectory $PSScriptRoot -WindowStyle Hidden",
      'exit 0',
      '',
    ].join('\n'))
    const profile = {
      infra: 'page:h1',
      build: [],
      artifact: { pick: ['dist/app.jar'] },
      targets: [{ host: '127.0.0.1', os: 'windows', remoteDir, fileName: 'app.jar', processKeyword: keyword }],
      activate: { kind: 'nohup', options: { startCmd: 'start.ps1', pollTimeout: 15 } },
      verify: { kind: 'process' },
    }
    const runtime = { kind: 'ssh', label: 'local', build: async () => localWindowsTransport() }

    const summary = await runDeployment({ projectRoot: root, profile, profileName: 'win-test', infraRuntime: runtime })
    assert.equal(summary.ok, true, summary.error)
    assert.equal(summary.targets[0].status, 'deployed')
    assert.equal(readFileSync(join(remoteDir, 'app.jar'), 'utf8'), 'new-artifact-bytes')
    assert.equal(existsSync(join(remoteDir, 'app.jar.uploading')), false)
    assert.equal(readFileSync(join(remoteDir, 'started.txt'), 'utf8').trim(), 'started')
    const backups = readdirSync(remoteDir).filter(name => name.startsWith('app.jar.bak.'))
    assert.equal(backups.length, 1)
    assert.equal(readFileSync(join(remoteDir, backups[0]), 'utf8'), 'old-artifact-bytes')
    assert.match(summary.stages.map(stage => stage.name).join(','), /artifact/)

    writeFileSync(join(remoteDir, 'app.jar'), 'broken-bytes')
    const rollback = await rollbackDeployment({
      profile,
      profileName: 'win-test',
      infraRuntime: runtime,
    })
    assert.equal(rollback.ok, true, JSON.stringify(rollback.targets))
    assert.equal(readFileSync(join(remoteDir, 'app.jar'), 'utf8'), 'old-artifact-bytes')
    assert.match(rollback.targets[0].backup, /^app\.jar\.bak\.\d{14}$/)
  } finally {
    killMarkerProcesses(win, keyword)
    rmSync(root, { recursive: true, force: true })
  }
})

test('runDeployment on Windows fails fast when the start script exits non-zero', { skip: !isWindows }, async () => {
  const root = tempDir('dsh-deploy-win-fail-')
  try {
    mkdirSync(join(root, 'dist'), { recursive: true })
    writeFileSync(join(root, 'dist', 'app.jar'), 'bytes')
    const remoteDir = join(root, 'remote')
    mkdirSync(remoteDir, { recursive: true })
    writeFileSync(join(remoteDir, 'broken.ps1'), "Write-Error 'launch exploded'\nexit 9\n")
    const profile = {
      infra: 'page:h1',
      build: [],
      artifact: { pick: ['dist/app.jar'] },
      targets: [{ host: '127.0.0.1', os: 'windows', remoteDir, fileName: 'app.jar', processKeyword: 'never-started' }],
      activate: { kind: 'nohup', options: { startCmd: 'broken.ps1', pollTimeout: 2 } },
      verify: { kind: 'process' },
    }
    const runtime = { kind: 'ssh', label: 'local', build: async () => localWindowsTransport() }
    const summary = await runDeployment({ projectRoot: root, profile, profileName: 'win-fail', infraRuntime: runtime })
    assert.equal(summary.ok, false)
    assert.match(summary.error, /start script exited with code 9/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('runDeployment on Windows surfaces a failing process lookup instead of polling to timeout', async () => {
  const root = tempDir('dsh-deploy-win-pids-')
  try {
    mkdirSync(join(root, 'dist'), { recursive: true })
    writeFileSync(join(root, 'dist', 'app.jar'), 'bytes')
    const transport = {
      async exec(command) {
        const script = decodePowershell(command)
        if (script.includes('Win32_Process')) return { code: 1, stdout: '', stderr: 'CIM unavailable' }
        return { code: 0, stdout: '', stderr: '' }
      },
      async put() {},
      async close() {},
    }
    const profile = {
      infra: 'page:h1',
      build: [],
      artifact: { pick: ['dist/app.jar'] },
      targets: [{ host: '127.0.0.1', os: 'windows', remoteDir: 'C:\\apps\\demo', fileName: 'app.jar', processKeyword: 'app.exe' }],
      activate: { kind: 'nohup', options: { startCmd: 'start.bat', pollTimeout: 30 } },
      verify: { kind: 'process' },
    }
    const summary = await runDeployment({
      projectRoot: root,
      profile,
      profileName: 'win-pids',
      infraRuntime: { kind: 'ssh', label: 'fake', build: async () => transport },
    })
    assert.equal(summary.ok, false)
    assert.match(summary.error, /process lookup failed: CIM unavailable/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
