/**
 * The agent-facing tools. Each one renders a self-contained result: the model
 * sees `render(...)` and never the structured value, so every fact needed to
 * act (workspace, profile, env, host, hashes, statuses, the exact failure) must
 * be in that text.
 *
 * One-click resolution is workspace-first: the calling session's workspace in
 * `workspaceRegistry` selects the workspace-bound profiles from the page config
 * (`$DSH_HOME/deploy/page.json`), and `env` (default `test`) must match exactly
 * one profile. Missing or ambiguous matches fail closed.
 *
 * @module dsh-deploy/tools
 */
import { defineTool } from './core.js'
import { runDeployment } from './engine.js'
import { createInfraRuntime } from './runtime.js'
import { loadInfra } from './config.js'
import {
  describePagePlan,
  hostOfProfile,
  loadPageConfig,
  recordRun,
  savePageConfig,
  toEngineProfile,
  validateConfig,
} from './page-store.js'
import { assertDeployable, profilesForWorkspace, resolveWorkspace, selectProfile } from './resolver.js'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

function line(text) {
  return { type: 'text', text }
}

function workspaceLine(workspace) {
  if (!workspace) return 'workspace: (unknown)'
  return `workspace: ${workspace.title ?? '(未命名)'} [${workspace.id ?? 'path'}] ${workspace.path ?? ''}`.trimEnd()
}

/**
 * Build the four tools bound to a host context. Tests inject `store`,
 * `infraLoader` and `runtimeFactory` to avoid touching real config or servers.
 */
export function createDeployTools({
  ctx = null,
  store = null,
  infraLoader = null,
  runtimeFactory = null,
} = {}) {
  const pageStore = store ?? {
    load: () => loadPageConfig(),
    save: config => savePageConfig(config),
  }
  const loadInfraInstances = () => (typeof infraLoader === 'function' ? infraLoader() : loadInfra().instances)
  const makeRuntime = typeof runtimeFactory === 'function' ? runtimeFactory : createInfraRuntime

  function listWorkspaces() {
    let registry = null
    try {
      registry = ctx && typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : null
    } catch {
      registry = null
    }
    if (!registry || typeof registry.list !== 'function') return []
    return registry.list().map(ws => ({
      id: ws.id,
      title: ws.title ?? null,
      path: ws.path,
      sessionIds: Array.isArray(ws.sessionIds) ? [...ws.sessionIds] : [],
    }))
  }

  function resolveContext(args, exec) {
    const workspaces = listWorkspaces()
    const workspace = resolveWorkspace({ workspaces, sessionId: exec?.sessionId, project: args.project })
    const config = pageStore.load()
    const selected = selectProfile({ config, workspaces, workspace, env: args.env, profile: args.profile })
    return { config, workspaces, ...selected }
  }

  const deployTargetsTool = defineTool({
    name: 'deploy_targets',
    description:
      'List the one-click deployment profiles bound to the current DSH workspace (from the 部署管理 page config), with environment, host and authorization state. Read-only. Use before deploy_plan/deploy_run when you need to see what is configured.',
    parameters: {
      project: { type: 'string', description: 'Optional explicit project root overriding the session workspace.' },
    },
    output: {
      schema: { type: 'json' },
      render(args, value) {
        const lines = [workspaceLine(value.workspace), '']
        if (value.profiles.length === 0) {
          lines.push('profiles: (none for this workspace — add one in the 部署管理 page)')
        } else {
          lines.push('profiles for this workspace:')
          for (const profile of value.profiles) {
            lines.push(`  [${profile.env}] ${profile.id}  ${profile.name}  host=${profile.hostName ?? profile.hostId}  ${profile.authorized ? 'authorized' : 'NOT authorized'}`)
          }
        }
        if (value.problems.length > 0) {
          lines.push('', 'page config problems:')
          for (const problem of value.problems) lines.push(`  ${problem}`)
        }
        return [line(lines.join('\n'))]
      },
    },
    async execute(args, exec) {
      const workspaces = listWorkspaces()
      const workspace = resolveWorkspace({ workspaces, sessionId: exec?.sessionId, project: args.project })
      const config = pageStore.load()
      const profiles = profilesForWorkspace(config, workspaces, workspace).map(profile => {
        const host = hostOfProfile(config, profile.id)
        return {
          id: profile.id,
          name: profile.name,
          env: profile.env,
          hostId: profile.hostId,
          hostName: host?.name ?? null,
          authorized: host?.authorized === true,
        }
      })
      return { workspace, profiles, problems: validateConfig(config) }
    },
  })

  const deployPlanTool = defineTool({
    name: 'deploy_plan',
    description:
      'Show exactly what a one-click deployment would do for the current DSH workspace: resolves the unique workspace-bound profile for env (default test), then lists build commands, artifact, target, authorization and activation. Read-only: runs no build, contacts no server.',
    parameters: {
      env: { type: 'string', enum: ['test', 'prod'], description: 'Target environment. Defaults to test. Use prod only when the user explicitly asked for production.' },
      profile: { type: 'string', description: 'Optional profile id or name within the current workspace, overriding env selection.' },
      project: { type: 'string', description: 'Optional explicit project root overriding the session workspace.' },
    },
    output: {
      schema: { type: 'json' },
      render(args, value) {
        return [line(value.text)]
      },
    },
    async execute(args, exec) {
      const { config, workspace, profile } = resolveContext(args, exec)
      const text = `${workspaceLine(workspace)}\n${describePagePlan(config, profile.id)}`
      return { text, workspace, env: profile.env, profileId: profile.id }
    },
  })

  const deployRunTool = defineTool({
    name: 'deploy_run',
    description:
      'One-click deploy for the current DSH workspace: resolves the unique workspace-bound profile for env (default test), checks host authorization, builds, hashes, uploads, backs up, restarts and verifies a new process. Supports Linux hosts and Windows hosts over direct SSH/OpenSSH (Windows start script: .ps1/.bat/.cmd). prod profiles require confirm="prod", passed only when the user explicitly asked to deploy to production. Serial and fail-fast.',
    parameters: {
      env: { type: 'string', enum: ['test', 'prod'], description: 'Target environment. Defaults to test. Use prod only when the user explicitly asked for production.' },
      profile: { type: 'string', description: 'Optional profile id or name within the current workspace, overriding env selection.' },
      project: { type: 'string', description: 'Optional explicit project root overriding the session workspace.' },
      dryRun: { type: 'boolean', description: 'Build and resolve the artifact, but do not touch any server.' },
      confirm: { type: 'string', description: 'Pass "prod" only when the user explicitly asked to deploy to production.' },
    },
    output: {
      schema: { type: 'json' },
      render(args, value) {
        const lines = [workspaceLine(value.workspace)]
        lines.push(`run ${value.runId} profile=${value.profile} [${value.profileId}] env=${value.env} ${value.ok ? 'OK' : 'FAILED'} in ${Math.round(value.durationMs / 1000)}s`)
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
      const { config, workspace, profile } = resolveContext(args, exec)
      assertDeployable(config, profile, { confirm: args.confirm })
      const { engineProfile, infra, infraName } = toEngineProfile(config, profile.id, loadInfraInstances())
      const runtime = makeRuntime({ infraName, infra, profile: engineProfile })
      const collected = []
      const startedAt = new Date().toISOString()
      const summary = await runDeployment({
        projectRoot: profile.projectRoot,
        profile: engineProfile,
        profileName: profile.name,
        infraRuntime: runtime,
        dryRun: args.dryRun === true,
        confirmProd: args.confirm === 'prod',
        log: entry => {
          collected.push(entry)
          exec?.log?.(entry)
        },
      })
      try {
        const current = pageStore.load()
        if (typeof pageStore.save === 'function' && (current.profiles ?? []).some(item => item.id === profile.id)) {
          pageStore.save(recordRun(current, {
            profileId: profile.id,
            profileName: profile.name,
            kind: 'deploy',
            startedAt,
            finishedAt: new Date().toISOString(),
            ok: summary.ok,
            failedAt: summary.failedAt ?? null,
            durationMs: summary.durationMs ?? null,
            dryRun: summary.dryRun === true,
            stages: summary.stages ?? [],
            targets: summary.targets ?? [],
            artifact: summary.artifact ?? null,
            logTail: collected.slice(-80),
          }))
        }
      } catch {
        /* history is best effort; a failed write must not hide the run result */
      }
      return { ...summary, workspace, env: profile.env, profileId: profile.id, log: collected }
    },
  })

  const deployStatusTool = defineTool({
    name: 'deploy_status',
    description:
      'Show the most recent deployment run recorded for the current DSH workspace profile (default test): stages, targets and the tail of its log. Read-only.',
    parameters: {
      env: { type: 'string', enum: ['test', 'prod'], description: 'Target environment. Defaults to test.' },
      profile: { type: 'string', description: 'Optional profile id or name within the current workspace, overriding env selection.' },
      project: { type: 'string', description: 'Optional explicit project root overriding the session workspace.' },
    },
    output: {
      schema: { type: 'json' },
      render(args, value) {
        if (!value.run) return [line(`${workspaceLine(value.workspace)}\nno deployment run recorded under ${value.runDir}`)]
        const run = value.run
        const lines = [workspaceLine(value.workspace), `profile: ${value.profileName} [${value.profileId}] env=${value.env}`]
        lines.push(`last run ${run.runId} profile=${run.profile} ${run.ok ? 'OK' : 'FAILED'}`)
        for (const stage of run.stages ?? []) lines.push(`  ${stage.name}: ${stage.status}${stage.error ? ` — ${stage.error}` : ''}`)
        for (const target of run.targets ?? []) lines.push(`  ${target.target}: ${target.status}${target.error ? ` — ${target.error}` : ''}`)
        if (value.logTail.length > 0) {
          lines.push('log tail:')
          for (const entry of value.logTail) lines.push(`  ${entry}`)
        }
        return [line(lines.join('\n'))]
      },
    },
    async execute(args, exec) {
      const { workspace, profile } = resolveContext(args, exec)
      const projectRoot = profile.projectRoot
      const runDir = join(projectRoot, '.dsh', 'deploy-runs')
      const fs = await import('node:fs')
      let names = []
      try {
        names = fs.readdirSync(runDir).filter(name => name.endsWith('.json') && !name.includes('manifest'))
      } catch {
        return { workspace, profileId: profile.id, profileName: profile.name, env: profile.env, runDir, run: null, logTail: [] }
      }
      if (names.length === 0) return { workspace, profileId: profile.id, profileName: profile.name, env: profile.env, runDir, run: null, logTail: [] }
      names.sort()
      const latest = names[names.length - 1]
      let run = null
      try {
        run = JSON.parse(readFileSync(join(runDir, latest), 'utf8'))
      } catch {
        run = null
      }
      let logTail = []
      try {
        const logName = latest.replace(/\.json$/, '.log')
        logTail = readFileSync(join(runDir, logName), 'utf8').trim().split(/\r?\n/).slice(-15)
      } catch {
        logTail = []
      }
      return { workspace, profileId: profile.id, profileName: profile.name, env: profile.env, runDir, run, logTail }
    },
  })

  return [deployTargetsTool, deployPlanTool, deployRunTool, deployStatusTool]
}
