/**
 * The deployment engine. It runs a fixed, serial pipeline and knows nothing
 * about JumpServer, Maven or any particular project: build steps, the artifact,
 * the transport and the activation recipe all come from configuration.
 *
 * Invariants enforced here (not in prompt text):
 * - one target at a time; a failure stops the run and later targets stay "not deployed"
 * - the previous artifact is kept as `<name>.bak.<timestamp>`
 * - the process poll excludes every PID seen before the restart
 * - a temporary upload is renamed into place, never overwritten mid-transfer
 * - `prod` requires an explicit confirmation argument
 *
 * @module dsh-deploy/engine
 */
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { currentRevision, ensureDir, expandPick, humanBytes, quote, resolveFrom, sha256File, writeJson } from './core.js'

/** Run one local command, streaming neither stdout nor stderr to the model but keeping a tail. */
export function runLocal(command, { cwd, timeoutMs = 15 * 60 * 1000, log = () => {}, env = null } = {}) {
  return new Promise((done, fail) => {
    log(`$ ${command}`)
    // Build steps frequently need their own toolchain (JAVA_HOME and friends);
    // the caller's environment is inherited, and the profile's values win.
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      env: env ? { ...process.env, ...env } : process.env,
    })
    if (env) log(`    env ${Object.keys(env).map(key => `${key}=${env[key]}`).join(' ')}`)
    let tail = ''
    const collect = chunk => {
      const text = chunk.toString('utf8')
      tail = (tail + text).slice(-8000)
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      fail(new Error(`local command timed out after ${timeoutMs} ms: ${command}`))
    }, timeoutMs)
    child.on('error', error => {
      clearTimeout(timer)
      fail(error)
    })
    child.on('close', code => {
      clearTimeout(timer)
      if (code === 0) done({ code, tail })
      else fail(new Error(`local command failed (exit ${code}): ${command}\n${tail.slice(-2000)}`))
    })
  })
}

/** Resolve the artifact path(s) a profile declares, failing loudly when ambiguous. */
export async function collectArtifacts(projectRoot, artifact) {
  const picks = artifact?.pick ?? []
  const exclude = artifact?.exclude ?? []
  const found = []
  for (const pattern of picks) {
    for (const path of expandPick(projectRoot, pattern)) {
      if (exclude.some(rule => path.endsWith(rule))) continue
      if (!found.includes(path)) found.push(path)
    }
  }
  if (found.length === 0) throw new Error(`no artifact matched: ${picks.join(', ')}`)
  if (found.length > 1) throw new Error(`artifact selection is ambiguous, ${found.length} files matched: ${found.join(', ')}`)
  const path = found[0]
  const stat = await import('node:fs').then(fs => fs.statSync(path))
  return { path, size: stat.size, sha256: await sha256File(path) }
}

/** Which build steps will run, as a plan the user can read before anything happens. */
export function describePlan({ project, profile, infra, artifact }) {
  const lines = []
  lines.push(`project: ${project}`)
  lines.push(`profile: ${profile.name}`)
  lines.push(`infra:   ${infra.kind} ${infra.baseUrl ?? infra.host ?? ''}`)
  lines.push('build:')
  if ((profile.build ?? []).length === 0) lines.push('  (no build steps)')
  for (const step of profile.build ?? []) {
    lines.push(step.kind === 'command' ? `  $ ${step.run}` : `  ${step.kind}: ${JSON.stringify(step.options ?? {})}`)
  }
  lines.push(`artifact: ${artifact ? `${artifact.path} (${humanBytes(artifact.size)}, sha256 ${artifact.sha256.slice(0, 12)}…)` : (profile.artifact?.pick ?? []).join(', ')}`)
  lines.push('targets:')
  for (const target of profile.targets ?? []) {
    lines.push(`  ${target.asset ?? target.host} ${target.account ?? target.username ?? ''} -> ${target.remoteDir}/${target.fileName ?? ''}`)
  }
  lines.push(`activate: ${profile.activate?.kind ?? 'none'}`)
  return lines.join('\n')
}

/**
 * Execute one deployment.
 *
 * @param {{
 *   projectRoot: string,
 *   profile: any,
 *   profileName: string,
 *   infraRuntime: {kind: string, label: string, build: (target: any, log: (line: string) => void) => Promise<any>},
 *   log?: (line: string) => void,
 *   dryRun?: boolean,
 *   confirmProd?: boolean,
 * }} options
 */
export async function runDeployment(options) {
  const {
    projectRoot,
    profile,
    profileName,
    infraRuntime,
    log: logSink = () => {},
    dryRun = false,
    confirmProd = false,
  } = options

  // Every line is both streamed to the caller and kept for the run log file.
  const logLines = []
  const log = line => {
    logLines.push(line)
    logSink(line)
  }

  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  if (profile.confirm?.prod === true && !confirmProd) {
    return {
      runId, profile: profileName, dryRun, ok: false, failedAt: 'confirm',
      error: 'this profile is marked as production: pass confirm="prod" to deploy it',
      durationMs: 0, artifact: null, stages: [], targets: [],
    }
  }
  const runDir = join(projectRoot, '.dsh', 'deploy-runs')
  const stages = []
  const targets = []
  const started = Date.now()

  const stage = async (name, action) => {
    const entry = { name, status: 'running', startedAt: new Date().toISOString() }
    stages.push(entry)
    log(`--- ${name}`)
    try {
      const value = await action()
      entry.status = 'ok'
      entry.finishedAt = new Date().toISOString()
      return value
    } catch (error) {
      entry.status = 'failed'
      entry.finishedAt = new Date().toISOString()
      entry.error = error.message
      throw error
    }
  }

  let artifact = null
  try {
    // 1. build
    for (const step of profile.build ?? []) {
      await stage(`build:${step.kind}${step.run ? '' : ''}`, async () => {
        if (step.kind !== 'command') throw new Error(`unsupported build step kind: ${step.kind}`)
        await runLocal(step.run, {
          cwd: resolveFrom(projectRoot, step.cwd ?? '.'),
          log,
          env: { ...(profile.envVars ?? {}), ...(step.env ?? {}) },
        })
      })
    }

    // 2. artifact + manifest
    artifact = await stage('artifact', async () => {
      const found = await collectArtifacts(projectRoot, profile.artifact ?? { pick: [] })
      const revision = await currentRevision(projectRoot)
      const manifest = {
        runId,
        profile: profileName,
        artifact: { file: found.path, bytes: found.size, sha256: found.sha256 },
        vcs: revision,
        builtAt: new Date().toISOString(),
      }
      writeJson(join(runDir, `${runId}-manifest.json`), manifest)
      log(`    artifact ${found.path} (${humanBytes(found.size)}) sha256 ${found.sha256.slice(0, 12)}…`)
      log(`    vcs ${revision.vcs} ${revision.revision ?? '(unknown)'}`)
      return { ...found, manifest }
    })

    if (dryRun) {
      for (const target of profile.targets ?? []) targets.push({ target: target.asset ?? target.host, status: 'skipped (dry-run)' })
    } else {
      // 3. ship + activate per target, strictly serial
      for (const target of profile.targets ?? []) {
        const record = { target: target.asset ?? target.host, status: 'running', steps: [] }
        targets.push(record)
        const transport = await infraRuntime.build(target, log)
        try {
          const remoteFile = `${target.remoteDir}/${target.fileName ?? artifact.path.split(/[\\/]/).pop()}`
          const keyword = target.processKeyword ?? profile.activate?.options?.processKeyword ?? target.fileName ?? ''
          const oldPids = keyword ? await readPids(transport, keyword) : []
          log(`target ${record.target}: old pids [${oldPids.join(', ')}]`)

          record.steps.push(await stepOf('precheck', () => transport.exec(`mkdir -p ${quote(target.remoteDir)} && test -d ${quote(target.remoteDir)}`)))

          // backup the current artifact, keeping the timestamp
          const backup = await transport.exec(`cd ${quote(target.remoteDir)} && if [ -f ${quote(target.fileName ?? '')} ]; then cp -p ${quote(target.fileName ?? '')} ${quote(target.fileName ?? '')}.bak.$(date +%Y%m%d%H%M%S); echo backed-up; else echo no-existing; fi`)
          log(`    backup: ${backup.stdout.trim() || backup.stderr.trim() || 'ok'}`)

          // upload: staged then renamed, so a partial transfer never replaces a live jar
          let lastPct = -10
          const startedAt = Date.now()
          await transport.put(artifact.path, remoteFile, artifact.sha256, ({ sent, total }) => {
            const pct = total > 0 ? Math.floor((sent / total) * 100) : 0
            if (pct < lastPct + 10) return
            lastPct = pct
            const seconds = Math.max((Date.now() - startedAt) / 1000, 0.001)
            log(`    upload ${pct}% (${(sent / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB, ${(sent / 1048576 / seconds).toFixed(1)} MB/s)`)
          })
          const staged = transport.lastStagedPath
          if (staged && staged !== remoteFile) {
            const moved = await transport.exec(`mv -f ${quote(staged)} ${quote(remoteFile)}`)
            if (moved.code !== 0) throw new Error(`move into place failed: ${moved.stderr.trim()}`)
          }
          log(`    uploaded -> ${remoteFile}`)

          // activate
          const startCmd = profile.activate?.options?.startCmd ?? './start.sh'
          const activated = await transport.exec(`cd ${quote(target.remoteDir)} && ${startCmd}`)
          log(`    start: exit ${activated.code}`)

          // verify: a new pid outside the pre-restart set
          const deadline = Date.now() + (profile.activate?.options?.pollTimeout ?? 300) * 1000
          let newPid = null
          while (Date.now() < deadline) {
            const pids = await readPids(transport, keyword)
            newPid = pids.find(pid => !oldPids.includes(pid)) ?? null
            if (newPid) break
            await new Promise(done => setTimeout(done, 2000))
          }
          if (!newPid) throw new Error(`no new process matching "${keyword}" appeared within the poll timeout`)
          log(`    verified: new pid ${newPid}`)

          // Optional second oracle: a listening port or an HTTP endpoint. The
          // process check alone can pass while the service is still booting.
          const verify = profile.verify ?? {}
          if (verify.kind === 'port' && verify.port) {
            const probe = await transport.exec(`(command -v nc >/dev/null && nc -z 127.0.0.1 ${Number(verify.port)}) || (exec 3<>/dev/tcp/127.0.0.1/${Number(verify.port)})`)
            if (probe.code !== 0) throw new Error(`port ${verify.port} is not listening after restart`)
            log(`    port ${verify.port} is listening`)
          }
          if (verify.kind === 'http' && verify.url) {
            const probe = await transport.exec(`curl -fsS -m 10 -o /dev/null ${quote(verify.url)}`)
            if (probe.code !== 0) throw new Error(`HTTP check failed for ${verify.url}`)
            log(`    HTTP check ok: ${verify.url}`)
          }
          record.status = 'deployed'
        } catch (error) {
          record.status = 'failed'
          record.error = error.message
          log(`target ${record.target} FAILED: ${error.message}`)
          throw error
        } finally {
          await transport.close?.()
        }
      }
    }

    const summary = {
      runId,
      profile: profileName,
      dryRun,
      ok: true,
      durationMs: Date.now() - started,
      artifact: artifact ? { file: artifact.path, bytes: artifact.size, sha256: artifact.sha256 } : null,
      stages,
      targets,
    }
    ensureDir(runDir)
    writeJson(join(runDir, `${runId}.json`), summary)
    writeFileSync(join(runDir, `${runId}.log`), `${logLines.join('\n')}\n`, 'utf8')
    return summary
  } catch (error) {
    const summary = {
      runId,
      profile: profileName,
      dryRun,
      ok: false,
      failedAt: stages.find(item => item.status === 'failed')?.name ?? 'unknown',
      error: error.message,
      durationMs: Date.now() - started,
      artifact: artifact ? { file: artifact.path, bytes: artifact.size, sha256: artifact.sha256 } : null,
      stages,
      targets,
    }
    ensureDir(runDir)
    writeJson(join(runDir, `${runId}.json`), summary)
    writeFileSync(join(runDir, `${runId}.log`), `${logLines.join('\n')}\n`, 'utf8')
    return summary
  }
}

async function readPids(transport, keyword) {
  const result = await transport.exec(`pgrep -f ${quote(keyword)} || true`)
  return result.stdout
    .split(/\s+/)
    .map(value => value.trim())
    .filter(value => value.length > 0)
    .map(Number)
    .filter(value => Number.isInteger(value))
}

async function stepOf(name, action) {
  const result = await action()
  return { name, code: result.code }
}

/** The newest `<file>.bak.<ts>` among the names a directory listing returned. */
export function pickLatestBackup(names, fileName) {
  const prefix = `${fileName}.bak.`
  const matches = names
    .map(name => name.trim())
    .filter(name => name.startsWith(prefix) && name.length > prefix.length)
    .sort()
  return matches.length > 0 ? matches[matches.length - 1] : null
}

/**
 * Put the newest backup back and restart. Deliberately manual: an automatic
 * rollback after a failed verify can turn one bad deploy into two, so the
 * caller decides and the run is recorded separately.
 */
export async function rollbackDeployment({ profile, profileName, infraRuntime, log = () => {} }) {
  const results = []
  for (const target of profile.targets ?? []) {
    const fileName = target.fileName ?? '(missing)'
    const entry = { target: target.asset ?? target.host, status: 'running' }
    results.push(entry)
    const transport = await infraRuntime.build(target, log)
    try {
      const listed = await transport.exec(`cd ${quote(target.remoteDir)} && ls -1 ${quote(`${fileName}.bak.*`)} 2>/dev/null || true`)
      const backup = pickLatestBackup(listed.stdout.split(/\r?\n/), fileName)
      if (backup === null) throw new Error(`no ${fileName}.bak.* in ${target.remoteDir}`)
      const keyword = target.processKeyword ?? profile.activate?.options?.processKeyword ?? fileName
      const oldPids = await readPids(transport, keyword)
      log(`rollback ${entry.target}: ${fileName} <- ${backup}`)
      const restored = await transport.exec(`cd ${quote(target.remoteDir)} && cp -p ${quote(backup)} ${quote(fileName)} && ${profile.activate?.options?.startCmd ?? './start.sh'}`)
      if (restored.code !== 0) throw new Error(`restore failed: ${restored.stderr.trim()}`)
      const deadline = Date.now() + (profile.activate?.options?.pollTimeout ?? 300) * 1000
      let pid = null
      while (Date.now() < deadline) {
        const pids = await readPids(transport, keyword)
        pid = pids.find(value => !oldPids.includes(value)) ?? null
        if (pid) break
        await new Promise(done => setTimeout(done, 2000))
      }
      if (!pid) throw new Error(`no new process matching "${keyword}" after rollback`)
      entry.status = 'rolled-back'
      entry.backup = backup
      entry.pid = pid
      log(`    restored from ${backup}, new pid ${pid}`)
    } catch (error) {
      entry.status = 'failed'
      entry.error = error.message
      log(`rollback ${entry.target} FAILED: ${error.message}`)
    } finally {
      await transport.close?.()
    }
  }
  const ok = results.every(item => item.status === 'rolled-back')
  return {
    profile: profileName,
    kind: 'rollback',
    ok,
    finishedAt: new Date().toISOString(),
    targets: results,
  }
}
