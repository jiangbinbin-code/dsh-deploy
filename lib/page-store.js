/**
 * The page-owned deployment configuration.
 *
 * The prototype's requirement was explicit: the management page keeps its own
 * copy of hosts and profiles instead of editing the per-project
 * `.dsh/deploy.json`. This store is that copy — one document under the DSH
 * home, written only through the page API.
 *
 * @module dsh-deploy/page-store
 */
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { deployHome } from './config.js'
import { ensureDir, readJson, writeJson } from './core.js'
import { isWindowsStartScript, normalizeOs } from './remote.js'

export const PAGE_CONFIG_FILE = 'page.json'
export const RUN_HISTORY_LIMIT = 50
export const UNLINKED_WORKSPACE_ID = '__unlinked__'

function normalizedPath(path) {
  return String(path ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLocaleLowerCase()
}

/** Resolve a profile's workspace without dropping profiles from older files. */
export function workspaceIdForProfile(profile, workspaces = []) {
  const direct = workspaces.find(workspace => workspace.id === profile.workspaceId)
  if (direct) return direct.id
  const root = normalizedPath(profile.projectRoot)
  const byPath = root && workspaces.find(workspace => normalizedPath(workspace.path) === root)
  return byPath?.id ?? UNLINKED_WORKSPACE_ID
}

export function pageConfigPath() {
  return join(deployHome(), PAGE_CONFIG_FILE)
}

export function emptyConfig() {
  return { version: 1, hosts: [], profiles: [], runs: [] }
}

export function loadPageConfig(path = pageConfigPath()) {
  const document = readJson(path, null)
  if (document === null) return emptyConfig()
  return {
    version: 1,
    hosts: Array.isArray(document.hosts) ? document.hosts : [],
    profiles: Array.isArray(document.profiles) ? document.profiles : [],
    runs: Array.isArray(document.runs) ? document.runs : [],
  }
}

export function savePageConfig(config, path = pageConfigPath()) {
  ensureDir(deployHome())
  const next = {
    version: 1,
    hosts: config.hosts ?? [],
    profiles: config.profiles ?? [],
    runs: (config.runs ?? []).slice(0, RUN_HISTORY_LIMIT),
  }
  writeJson(path, next)
  return next
}

/** Validate the fields the runner depends on; returns a list of problems. */
export function validateConfig(config) {
  const problems = []
  if (!Array.isArray(config.hosts)) problems.push('hosts must be an array')
  if (!Array.isArray(config.profiles)) problems.push('profiles must be an array')
  const hostIds = new Set((config.hosts ?? []).map(host => host.id))
  for (const host of config.hosts ?? []) {
    if (!host.id) problems.push('host.id is required')
    if (!host.name) problems.push(`host ${host.id}: name is required`)
    if (host.kind !== 'ssh' && host.kind !== 'jumpserver') problems.push(`host ${host.name}: kind must be ssh or jumpserver`)
    if (host.os !== undefined && host.os !== 'linux' && host.os !== 'windows') problems.push(`host ${host.name}: os must be linux or windows`)
    if (host.kind === 'jumpserver' && host.os === 'windows') problems.push(`host ${host.name}: Windows hosts require SSH direct (OpenSSH); JumpServer Windows is not supported`)
    if (host.kind === 'ssh' && !host.host) problems.push(`host ${host.name}: address is required`)
    if (host.kind === 'jumpserver' && !host.infra) problems.push(`host ${host.name}: infra instance is required`)
  }
  for (const profile of config.profiles ?? []) {
    if (!profile.id) problems.push('profile.id is required')
    if (!profile.name) problems.push(`profile ${profile.id}: name is required`)
    if (!hostIds.has(profile.hostId)) problems.push(`profile ${profile.name}: hostId does not reference a host`)
    if (!profile.artifact) problems.push(`profile ${profile.name}: artifact is required`)
    if (!profile.remoteDir) problems.push(`profile ${profile.name}: remoteDir is required`)
    if (!profile.projectRoot) problems.push(`profile ${profile.name}: projectRoot is required (the working copy to build)`)
    if (profile.envVars !== undefined && (typeof profile.envVars !== 'object' || profile.envVars === null || Array.isArray(profile.envVars))) {
      problems.push(`profile ${profile.name}: envVars must be an object of KEY=value`)
    }
    if (profile.env !== 'test' && profile.env !== 'prod') problems.push(`profile ${profile.name}: env must be test or prod`)
    const host = (config.hosts ?? []).find(item => item.id === profile.hostId)
    if (host?.os === 'windows' && profile.startCmd && !isWindowsStartScript(profile.startCmd)) {
      problems.push(`profile ${profile.name}: Windows startCmd must be a .ps1, .bat or .cmd script`)
    }
  }
  return problems
}

/**
 * Turn one page profile into what the engine consumes.
 * @returns {{engineProfile: any, infra: any, infraName: string, target: any, profile: any}}
 */
export function toEngineProfile(config, profileId, infraInstances = {}) {
  const profile = (config.profiles ?? []).find(item => item.id === profileId)
  if (!profile) throw new Error(`profile ${profileId} not found`)
  const host = (config.hosts ?? []).find(item => item.id === profile.hostId)
  if (!host) throw new Error(`host for profile ${profile.name} not found`)

  let infra
  let infraName
  let target
  if (host.kind === 'ssh') {
    const os = normalizeOs(host.os)
    infraName = `page:${host.id}`
    infra = {
      kind: 'ssh',
      host: host.host,
      port: host.port ?? 22,
      acceptNewHost: host.acceptNewHost === true,
      connectTimeoutMs: host.connectTimeoutMs,
      os,
    }
    target = {
      host: host.host,
      port: host.port ?? 22,
      username: host.username,
      credential: host.credential,
      remoteDir: profile.remoteDir,
      fileName: profile.fileName,
      processKeyword: profile.processKeyword,
      os,
    }
  } else {
    infraName = host.infra
    infra = infraInstances[host.infra]
    if (!infra) throw new Error(`infra instance ${host.infra} not found`)
    target = {
      asset: host.asset,
      account: host.account,
      remoteDir: profile.remoteDir,
      fileName: profile.fileName,
      processKeyword: profile.processKeyword,
      os: 'linux',
    }
  }

  const os = target.os ?? 'linux'
  const engineProfile = {
    infra: infraName,
    chunkSizeMB: profile.chunkSizeMB ?? 0,
    envVars: profile.envVars ?? {},
    verify: profile.verify ?? { kind: 'process' },
    build: profile.build ?? [],
    artifact: { pick: [profile.artifact] },
    targets: [target],
    activate: {
      kind: profile.activateKind ?? 'nohup',
      options: {
        startCmd: profile.startCmd || (os === 'windows' ? 'start.bat' : './start.sh'),
        processKeyword: profile.processKeyword,
        pollTimeout: profile.pollTimeout ?? 300,
      },
    },
    ...(profile.env === 'prod' ? { confirm: { prod: true } } : {}),
  }
  return { engineProfile, infra, infraName, target, profile }
}

/** Resolve a stored host directly for connectivity checks, even without a profile. */
export function toEngineHost(config, hostId, infraInstances = {}) {
  const host = (config.hosts ?? []).find(item => item.id === hostId)
  if (!host) throw new Error(`host ${hostId} not found`)
  if (host.kind === 'ssh') {
    const os = normalizeOs(host.os)
    return {
      host,
      infraName: `page:${host.id}`,
      infra: {
        kind: 'ssh',
        host: host.host,
        port: host.port ?? 22,
        acceptNewHost: false,
        connectTimeoutMs: host.connectTimeoutMs,
        os,
      },
      target: {
        host: host.host,
        port: host.port ?? 22,
        username: host.username,
        credential: host.credential,
        os,
      },
    }
  }
  if (host.kind === 'jumpserver') {
    const infra = infraInstances[host.infra]
    if (!infra) throw new Error(`infra instance ${host.infra} not found`)
    return {
      host,
      infraName: host.infra,
      infra,
      target: { asset: host.asset, account: host.account },
    }
  }
  throw new Error(`unsupported host kind "${host.kind}"`)
}

/** Append a finished run, keeping the history bounded. */
export function recordRun(config, run) {
  const next = { ...config, runs: [{ id: randomUUID(), ...run }, ...(config.runs ?? [])].slice(0, RUN_HISTORY_LIMIT) }
  return next
}

/**
 * Session authorization: a host may only be deployed to after it is explicitly
 * authorized. This is the page's answer to "who allowed this machine to be
 * touched", and a production profile additionally requires it.
 */
export function setAuthorized(config, hostId, authorized) {
  const host = (config.hosts ?? []).find(item => item.id === hostId)
  if (!host) throw new Error(`host ${hostId} not found`)
  return {
    ...config,
    hosts: config.hosts.map(item => (item.id === hostId ? { ...item, authorized: authorized === true } : item)),
  }
}

export function isAuthorized(config, hostId) {
  const host = (config.hosts ?? []).find(item => item.id === hostId)
  return Boolean(host && host.authorized === true)
}

/** Which host a profile deploys to. */
export function hostOfProfile(config, profileId) {
  const profile = (config.profiles ?? []).find(item => item.id === profileId)
  if (!profile) return null
  return (config.hosts ?? []).find(item => item.id === profile.hostId) ?? null
}

/** Describe one page-managed profile without touching any server. */
export function describePagePlan(config, profileIdOrName) {
  const profile = (config.profiles ?? []).find(item => item.id === profileIdOrName || item.name === profileIdOrName)
  if (!profile) {
    const names = (config.profiles ?? []).map(item => `${item.id} (${item.name})`).join(', ')
    throw new Error(`page profile "${profileIdOrName}" not found; available: ${names || '(none)'}`)
  }
  const host = (config.hosts ?? []).find(item => item.id === profile.hostId)
  const lines = []
  lines.push(`source:  page config (~/.dsh/deploy/page.json)`)
  lines.push(`profile: ${profile.name} [${profile.id}]  env=${profile.env}`)
  const osLabel = host?.kind === 'ssh' ? `, ${host.os === 'windows' ? 'Windows' : 'Linux'}` : ''
  lines.push(`host:    ${host ? `${host.name} (${host.kind === 'ssh' ? `${host.username ?? ''}@${host.host}:${host.port ?? 22}${osLabel}` : `${host.infra} → ${host.asset}/${host.account}`})` : '(未绑定)'}`)
  lines.push(`authorized: ${host && host.authorized ? 'yes' : 'no (deploy will be refused)'}`)
  if (host && host.kind === 'ssh') lines.push(`fingerprint: ${host.trusted ? 'pinned' : 'not pinned'}`)
  lines.push(`project: ${profile.projectRoot ?? '(未填写)'}`)
  lines.push('build:')
  if ((profile.build ?? []).length === 0) lines.push('  (no build steps)')
  for (const step of profile.build ?? []) lines.push(step.kind === 'command' ? `  $ ${step.run}` : `  ${step.kind}: ${JSON.stringify(step.options ?? {})}`)
  lines.push(`artifact: ${profile.artifact ?? '(未填写)'}`)
  const targetPath = host?.kind === 'ssh' && host.os === 'windows'
    ? `${profile.remoteDir ?? '?'}\\${profile.fileName ?? ''}`
    : `${profile.remoteDir ?? '?'}/${profile.fileName ?? ''}`
  lines.push(`target:   ${targetPath}`)
  lines.push(`activate: ${profile.startCmd ?? './start.sh'}  (keyword ${profile.processKeyword ?? '-'}, timeout ${profile.pollTimeout ?? 300}s)`)
  lines.push(`chunk:    ${profile.chunkSizeMB ?? 0} MB`)
  return lines.join('\n')
}

/** One run rendered for a detail panel: what ran, on what, and how it ended. */
export function summarizeRun(run) {
  if (!run) return null
  const seconds = run.durationMs ? Math.round(run.durationMs / 1000) : null
  return {
    id: run.id,
    kind: run.kind ?? 'deploy',
    profileName: run.profileName ?? run.profileId,
    ok: run.ok,
    startedAt: run.startedAt ?? null,
    finishedAt: run.finishedAt ?? null,
    durationSeconds: seconds,
    failedAt: run.failedAt ?? null,
    artifact: run.artifact ?? null,
    stages: (run.stages ?? []).map(stage => ({ name: stage.name, status: stage.status, error: stage.error ?? null })),
    targets: (run.targets ?? []).map(target => ({ target: target.target, status: target.status, error: target.error ?? null })),
  }
}
