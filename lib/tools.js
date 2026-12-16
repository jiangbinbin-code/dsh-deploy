/**
 * The agent-facing tools. Each one renders a self-contained result: the model
 * sees `render(...)` and never the structured value, so every fact needed to
 * act (paths, hashes, statuses, the exact failure) must be in that text.
 *
 * @module dsh-deploy/tools
 */
import { defineTool } from './core.js'
import { infraPath, loadInfra, loadProjectConfig, resolveProfile, vaultPath } from './config.js'
import { collectArtifacts, describePlan, runDeployment } from './engine.js'
import { createInfraRuntime } from './runtime.js'
import { resolve } from 'node:path'
import { readJson } from './core.js'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { describePagePlan, loadPageConfig, validateConfig } from './page-store.js'

function projectRootOf(args) {
  return resolve(args.project && args.project.length > 0 ? args.project : process.cwd())
}

function line(text) {
  return { type: 'text', text }
}

export const deployTargetsTool = defineTool({
  name: 'deploy_targets',
  description:
    'List the deployment profiles of a project and the infra instances (bastion or direct SSH) they reference. Read this before deploy_plan.',
  parameters: {
    project: { type: 'string', description: 'Absolute project directory. Defaults to the host working directory.' },
  },
  output: {
    schema: { type: 'json' },
    render(args, value) {
      const lines = [`project: ${value.project}`, '']
      lines.push('profiles:')
      for (const profile of value.profiles) {
        lines.push(`  ${profile.name}  infra=${profile.infra}  targets=${profile.targets}`)
      }
      lines.push('')
      lines.push('infra instances:')
      for (const instance of value.infra) {
        lines.push(`  ${instance.name}  kind=${instance.kind}  ${instance.address ?? ''}`)
      }
      if (value.page.hosts.length > 0 || value.page.profiles.length > 0) {
        lines.push('')
        lines.push('page config (~/.dsh/deploy/page.json):')
        for (const host of value.page.hosts) {
          lines.push(`  host ${host.name}  ${host.kind} ${host.target}  ${host.authorized ? 'authorized' : 'NOT authorized'}`)
        }
        for (const profile of value.page.profiles) {
          lines.push(`  profile ${profile.id}  ${profile.name}  env=${profile.env}  host=${profile.hostId}`)
        }
      }
      if (value.page.problems.length > 0) {
        lines.push('')
        for (const problem of value.page.problems) lines.push(`page problem: ${problem}`)
      }
      if (value.warnings.length > 0) {
        lines.push('')
        for (const warning of value.warnings) lines.push(`warning: ${warning}`)
      }
      return [line(lines.join('\n'))]
    },
  },
  async execute(args) {
    const project = projectRootOf(args)
    const warnings = []
    let profiles = []
    try {
      profiles = Object.entries(loadProjectConfig(project).profiles).map(([name, value]) => ({
        name,
        infra: value.infra ?? '(missing)',
        targets: (value.targets ?? []).length,
      }))
    } catch (error) {
      // A page-managed project may have no `.dsh/deploy.json` at all.
      warnings.push(error.message)
    }
    let infra = []
    try {
      infra = Object.entries(loadInfra().instances).map(([name, value]) => ({
        name,
        kind: value.kind ?? 'ssh',
        address: value.baseUrl ?? value.host ?? '',
      }))
    } catch (error) {
      warnings.push(error.message)
    }
    let page = { hosts: [], profiles: [], problems: [] }
    try {
      const config = loadPageConfig()
      page = {
        hosts: config.hosts.map(host => ({
          name: host.name,
          kind: host.kind,
          target: host.kind === 'ssh' ? `${host.host}:${host.port ?? 22}` : `${host.asset}/${host.account}`,
          authorized: host.authorized === true,
        })),
        profiles: config.profiles.map(profile => ({ id: profile.id, name: profile.name, env: profile.env, hostId: profile.hostId })),
        problems: validateConfig(config),
      }
    } catch (error) {
      page.problems = [error.message]
    }
    return {
      project,
      profiles,
      infra,
      warnings,
      page,
    }
  },
})

export const deployPlanTool = defineTool({
  name: 'deploy_plan',
  description:
    'Show exactly what a deployment would do: build commands, artifact, targets, activation step and the transport path. Runs no build, contacts no server.',
  parameters: {
    project: { type: 'string', description: 'Absolute project directory.' },
    profile: { type: 'string', description: 'Profile name. Defaults to the first one declared.' },
  },
  output: {
    schema: { type: 'json' },
    render(args, value) {
      return [line(value.text)]
    },
  },
  async execute(args) {
    const project = projectRootOf(args)
    try {
      const resolved = resolveProfile(project, args.profile)
      let artifact = null
      try {
        artifact = await collectArtifacts(project, resolved.profile.artifact ?? { pick: [] })
      } catch {
        // A plan is still useful before the first build.
        artifact = null
      }
      return { text: describePlan({ project, profile: resolved.profile, infra: resolved.infra, artifact }) }
    } catch (error) {
      if (!/project config not found/.test(error.message)) throw error
      // Page-managed projects keep their configuration outside the repository.
      const config = loadPageConfig()
      const target = args.profile ?? (config.profiles[0] && config.profiles[0].id)
      if (!target) throw new Error('no project config and no page profile is configured')
      return { text: describePagePlan(config, target) }
    }
  },
})

export const deployRunTool = defineTool({
  name: 'deploy_run',
  description:
    'Run a deployment: build, hash the artifact, upload it to each target over the configured transport, keep the previous file as .bak.<timestamp>, restart with the start command, then verify a new process appeared. Serial and fail-fast: one failed target stops the run.',
  parameters: {
    project: { type: 'string', description: 'Absolute project directory.' },
    profile: { type: 'string', description: 'Profile name. Defaults to the first one declared.' },
    dryRun: { type: 'boolean', description: 'Build and resolve the artifact, but do not touch any server.' },
    confirm: { type: 'string', description: 'Pass "prod" to allow a profile marked as production.' },
  },
  output: {
    schema: { type: 'json' },
    render(args, value) {
      const lines = []
      lines.push(`run ${value.runId} profile=${value.profile} ${value.ok ? 'OK' : 'FAILED'} in ${Math.round(value.durationMs / 1000)}s`)
      if (value.artifact) lines.push(`artifact: ${value.artifact.file} (${value.artifact.bytes} bytes, sha256 ${value.artifact.sha256})`)
      lines.push('stages:')
      for (const stage of value.stages) lines.push(`  ${stage.name}: ${stage.status}${stage.error ? ` — ${stage.error}` : ''}`)
      if (value.targets.length > 0) {
        lines.push('targets:')
        for (const target of value.targets) lines.push(`  ${target.target}: ${target.status}${target.error ? ` — ${target.error}` : ''}`)
      }
      if (!value.ok) lines.push(`failed at: ${value.failedAt}`)
      lines.push('log:')
      for (const entry of value.log.slice(-40)) lines.push(`  ${entry}`)
      return [line(lines.join('\n'))]
    },
  },
  async execute(args, exec) {
    const project = projectRootOf(args)
    const resolved = resolveProfile(project, args.profile)
    const runtime = createInfraRuntime({ infraName: resolved.infraName, infra: resolved.infra, profile: resolved.profile })
    const collected = []
    const summary = await runDeployment({
      projectRoot: project,
      profile: resolved.profile,
      profileName: resolved.name,
      infraRuntime: runtime,
      dryRun: args.dryRun === true,
      confirmProd: args.confirm === 'prod',
      log: entry => {
        collected.push(entry)
        exec?.log?.(entry)
      },
    })
    return { ...summary, log: collected }
  },
})

export const deployStatusTool = defineTool({
  name: 'deploy_status',
  description: 'Show the most recent deployment run of a project: stages, targets and the tail of its log.',
  parameters: {
    project: { type: 'string', description: 'Absolute project directory.' },
  },
  output: {
    schema: { type: 'json' },
    render(args, value) {
      if (!value.run) return [line(`no deployment run recorded under ${value.runDir}`)]
      const run = value.run
      const lines = [`last run ${run.runId} profile=${run.profile} ${run.ok ? 'OK' : 'FAILED'}`]
      for (const stage of run.stages ?? []) lines.push(`  ${stage.name}: ${stage.status}${stage.error ? ` — ${stage.error}` : ''}`)
      for (const target of run.targets ?? []) lines.push(`  ${target.target}: ${target.status}${target.error ? ` — ${target.error}` : ''}`)
      if (value.logTail.length > 0) {
        lines.push('log tail:')
        for (const entry of value.logTail) lines.push(`  ${entry}`)
      }
      return [line(lines.join('\n'))]
    },
  },
  async execute(args) {
    const project = projectRootOf(args)
    const runDir = join(project, '.dsh', 'deploy-runs')
    const fs = await import('node:fs')
    let names = []
    try {
      names = fs.readdirSync(runDir).filter(name => name.endsWith('.json') && !name.includes('manifest'))
    } catch {
      return { runDir, run: null, logTail: [] }
    }
    names.sort()
    if (names.length === 0) return { runDir, run: null, logTail: [] }
    const latest = names[names.length - 1]
    const run = readJson(join(runDir, latest), null)
    let logTail = []
    try {
      const logName = latest.replace(/\.json$/, '.log')
      logTail = readFileSync(join(runDir, logName), 'utf8').trim().split(/\r?\n/).slice(-15)
    } catch {
      logTail = []
    }
    return { runDir, run, logTail }
  },
})

export { infraPath, vaultPath }
