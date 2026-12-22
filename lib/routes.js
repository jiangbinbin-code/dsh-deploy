/**
 * JSON API for the deployment page.
 *
 * Mounted on the shared DSH web server under `/deploy`. The page owns its
 * configuration document; these routes are the only writer, so the file format
 * and the UI cannot drift apart.
 *
 * @module dsh-deploy/routes
 */
import { randomUUID } from 'node:crypto'
import { loadInfra } from './config.js'
import { rollbackDeployment, runDeployment } from './engine.js'
import { createInfraRuntime } from './runtime.js'
import {
  hostOfProfile,
  isAuthorized,
  loadPageConfig,
  recordRun,
  savePageConfig,
  setAuthorized,
  summarizeRun,
  toEngineHost,
  toEngineProfile,
  workspaceIdForProfile,
  validateConfig,
} from './page-store.js'
import { hostKey, loadKnownHosts, saveKnownHosts } from './known-hosts.js'

export const ROUTE_PREFIX = '/deploy'
const MAX_BODY_BYTES = 1024 * 1024

/** Runs started from the page that have not finished yet. */
const activeRuns = new Map()

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

function readBody(req) {
  return new Promise((done, fail) => {
    let size = 0
    const chunks = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        fail(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.length === 0) return done(null)
      try {
        done(JSON.parse(text))
      } catch (error) {
        fail(new Error(`invalid JSON body: ${error.message}`))
      }
    })
    req.on('error', fail)
  })
}

function infraNames() {
  try {
    return Object.entries(loadInfra().instances).map(([name, value]) => ({
      name,
      kind: value.kind ?? 'ssh',
      address: value.baseUrl ?? value.host ?? '',
    }))
  } catch {
    return []
  }
}

/** Page-facing view: the stored document plus what the page cannot infer. */
function stateView(config = loadPageConfig(), workspaceRegistry = null) {
  const workspaces = workspaceRegistry && typeof workspaceRegistry.list === 'function'
    ? workspaceRegistry.list().map(workspace => ({ id: workspace.id, title: workspace.title, path: workspace.path }))
    : []
  return {
    version: 1,
    workspaces,
    // Host rows carry the two facts the page must not infer: whether a host
    // key is pinned, and whether this session may deploy to it at all.
    hosts: (config.hosts ?? []).map(host => {
      const fingerprint = host.kind === 'ssh' ? loadKnownHosts()[hostKey(host.host, host.port ?? 22)] ?? null : null
      return { ...host, fingerprint, trusted: Boolean(fingerprint), authorized: host.authorized === true }
    }),
    profiles: (config.profiles ?? []).map(profile => ({ ...profile, workspaceId: workspaceIdForProfile(profile, workspaces) })),
    runs: [
      ...(config.runs ?? []),
      ...[...activeRuns.values()].map(run => ({
        id: run.id,
        profileId: run.profileId,
        startedAt: run.startedAt,
        ok: null,
        running: true,
        stages: run.stages,
        logTail: run.log.slice(-40),
      })),
    ].slice(0, 50).map(run => ({ ...run, summary: summarizeRun(run) })),
    infra: infraNames(),
    configPath: '~/.dsh/deploy/page.json',
  }
}

function sameHostIdentity(a, b) {
  if (!a || !b || a.kind !== b.kind) return false
  if (a.kind === 'ssh') {
    return a.host === b.host
      && (a.port ?? 22) === (b.port ?? 22)
      && (a.username ?? '') === (b.username ?? '')
      && (a.credential ?? '') === (b.credential ?? '')
  }
  if (a.kind === 'jumpserver') return a.infra === b.infra && a.asset === b.asset && a.account === b.account
  return false
}

function configFromClient(body, current) {
  const previousHosts = new Map((current.hosts ?? []).map(host => [host.id, host]))
  const hosts = (body.hosts ?? []).map(host => {
    const { fingerprint, trusted, password, privateKey, ...persistable } = host
    const previous = previousHosts.get(host.id)
    return { ...persistable, authorized: sameHostIdentity(previous, host) && previous.authorized === true }
  })
  return { ...body, hosts, runs: current.runs ?? [] }
}

async function startRun(body, { store, infraLoader, runtimeFactory }) {
  const config = store.load()
  const profileId = body?.profileId
  if (!profileId) throw new Error('profileId is required')
  const host = hostOfProfile(config, profileId)
  if (!host) throw new Error(`profile ${profileId} is not bound to a host`)
  if (!isAuthorized(config, host.id)) throw new Error(`host ${host.name} is not authorized in this session`)
  const { engineProfile, infra, infraName, profile } = toEngineProfile(config, profileId, infraLoader())
  const runId = randomUUID()
  const startedAt = new Date().toISOString()
  const log = []
  const record = { id: runId, profileId, startedAt, stages: [], log }
  activeRuns.set(runId, record)

  const runtime = runtimeFactory({ infraName, infra, profile: engineProfile })
  // Fire and forget: the page follows progress through GET /deploy/state.
  ;(async () => {
    const summary = await runDeployment({
      projectRoot: profile.projectRoot ?? process.cwd(),
      profile: engineProfile,
      profileName: profile.name,
      infraRuntime: runtime,
      dryRun: body?.dryRun === true,
      confirmProd: body?.confirm === 'prod',
      log: line => {
        log.push(line)
        record.stages = summaryPlaceholder(record.stages, line)
      },
    })
    record.summary = summary
    record.ok = summary.ok
    record.finishedAt = new Date().toISOString()
    record.stages = summary.stages ?? []
    log.push(...(summary.error ? [`failed: ${summary.error}`] : []))
    activeRuns.delete(runId)
    try {
      const current = store.load()
      store.save(recordRun(current, {
        profileId,
        profileName: profile.name,
        kind: 'deploy',
        startedAt,
        finishedAt: record.finishedAt,
        ok: summary.ok,
        failedAt: summary.failedAt ?? null,
        durationMs: summary.durationMs ?? null,
        dryRun: summary.dryRun === true,
        stages: summary.stages ?? [],
        targets: summary.targets ?? [],
        artifact: summary.artifact ?? null,
        logTail: log.slice(-80),
      }))
    } catch {
      /* a failed history write must not lose the run result already returned */
    }
  })()
  return { runId, startedAt, profileId }
}

function summaryPlaceholder(stages, line) {
  const match = /^--- (.+)$/.exec(line.trim())
  if (!match) return stages
  return [...stages, { name: match[1], status: 'running', startedAt: new Date().toISOString() }]
}

async function startRollback(body, { store, infraLoader, runtimeFactory }) {
  const config = store.load()
  const profileId = body?.profileId
  if (!profileId) throw new Error('profileId is required')
  const host = hostOfProfile(config, profileId)
  if (!host) throw new Error(`profile ${profileId} is not bound to a host`)
  if (!isAuthorized(config, host.id)) throw new Error(`host ${host.name} is not authorized in this session`)
  const { engineProfile, infra, infraName, profile } = toEngineProfile(config, profileId, infraLoader())
  const runId = randomUUID()
  const startedAt = new Date().toISOString()
  const log = []
  activeRuns.set(runId, { id: runId, profileId, startedAt, stages: [], log })
  const runtime = runtimeFactory({ infraName, infra, profile: engineProfile })
  ;(async () => {
    const summary = await rollbackDeployment({
      profile: engineProfile,
      profileName: profile.name,
      infraRuntime: runtime,
      log: line => log.push(line),
    })
    activeRuns.delete(runId)
    try {
      store.save(recordRun(store.load(), {
        profileId,
        profileName: profile.name,
        startedAt,
        finishedAt: summary.finishedAt,
        ok: summary.ok,
        kind: 'rollback',
        stages: (summary.targets ?? []).map(target => ({ name: `rollback ${target.target}`, status: target.status, error: target.error })),
        targets: summary.targets ?? [],
        logTail: log.slice(-80),
      }))
    } catch {
      /* history is best-effort */
    }
  })()
  return { runId, startedAt, profileId, kind: 'rollback' }
}

/**
 * @param {{ctx: any, webServer?: any}} options
 * @returns {() => void} disposer
 */
export function registerDeployRoutes({
  ctx,
  webServer = null,
  store = { load: loadPageConfig, save: savePageConfig },
  infraLoader = () => loadInfra().instances,
  runtimeFactory = createInfraRuntime,
  isProfileRunning = profileId => [...activeRuns.values()].some(run => run.profileId === profileId),
  credentialWriter = null,
}) {
  const server = webServer ?? (ctx && ctx.webServer)
  if (!server || typeof server.register !== 'function') throw new Error('the host has no web server to mount /deploy on')
  let workspaceRegistry = null
  try { workspaceRegistry = ctx && typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : null } catch { workspaceRegistry = null }
  const handler = async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local')
    const path = url.pathname.replace(/\/+$/, '')
    try {
      if (req.method === 'GET' && (path === ROUTE_PREFIX || path === `${ROUTE_PREFIX}/state`)) {
        return sendJson(res, 200, stateView(store.load(), workspaceRegistry))
      }
      if (req.method === 'PUT' && path === `${ROUTE_PREFIX}/state`) {
        const body = await readBody(req)
        const problems = validateConfig(body ?? {})
        if (problems.length > 0) return sendJson(res, 400, { problems })
        const current = store.load()
        const sanitized = configFromClient(body, current)
        for (const host of body.hosts ?? []) {
          if (host.password || host.privateKey) {
            const credentialRef = `deploy/ssh-${host.id}`
            const savedHost = sanitized.hosts.find(item => item.id === host.id)
            if (savedHost) savedHost.credential = credentialRef
            if (typeof credentialWriter !== 'function') return sendJson(res, 503, { error: '本机凭据存储当前不可用，SSH 凭据未保存' })
            await credentialWriter(credentialRef, host.privateKey
              ? JSON.stringify({ username: host.username, privateKey: host.privateKey })
              : JSON.stringify({ username: host.username, password: host.password }))
          }
        }
        store.save(sanitized)
        return sendJson(res, 200, stateView(store.load(), workspaceRegistry))
      }
      if (req.method === 'POST' && path === `${ROUTE_PREFIX}/hosts/probe`) {
        const body = await readBody(req)
        if (!body?.hostId) return sendJson(res, 400, { error: 'hostId is required' })
        const config = store.load()
        const resolved = toEngineHost(config, body.hostId, infraLoader())
        const runtime = runtimeFactory({ infraName: resolved.infraName, infra: resolved.infra, profile: {} })
        const checkedAt = new Date().toISOString()
        try {
          const result = await runtime.checkConnectivity(resolved.target)
          return sendJson(res, 200, { hostId: body.hostId, checkedAt, ...result })
        } catch (error) {
          const detail = /credential reference is not configured/i.test(error.message)
            ? 'SSH 密码尚未保存在本机凭据库；请编辑配置、输入 SSH 密码并保存后重试。'
            : error.message
          return sendJson(res, 200, {
            hostId: body.hostId,
            checkedAt,
            ok: false,
            kind: resolved.host.kind,
            checks: [{ name: '通信检测', status: 'fail', detail }],
            error: detail,
          })
        }
      }
      const deleteProfileMatch = req.method === 'DELETE' && new RegExp(`^${ROUTE_PREFIX}/profiles/([^/]+)$`).exec(path)
      if (deleteProfileMatch) {
        const profileId = decodeURIComponent(deleteProfileMatch[1])
        if (isProfileRunning(profileId)) return sendJson(res, 409, { error: '配置正在运行，暂时不能删除' })
        const config = store.load()
        if (!(config.profiles ?? []).some(profile => profile.id === profileId)) return sendJson(res, 404, { error: `profile ${profileId} not found` })
        store.save({
          ...config,
          profiles: config.profiles.filter(profile => profile.id !== profileId),
          runs: (config.runs ?? []).filter(run => run.profileId !== profileId),
        })
        return sendJson(res, 200, stateView(store.load(), workspaceRegistry))
      }
      if (req.method === 'GET' && path === `${ROUTE_PREFIX}/runs`) {
        const config = store.load()
        return sendJson(res, 200, { runs: config.runs ?? [] })
      }
      if (req.method === 'GET' && path === `${ROUTE_PREFIX}/preflight`) {
        const profileId = url.searchParams.get('profileId')
        if (!profileId) return sendJson(res, 400, { error: 'profileId is required' })
        const resolved = toEngineProfile(store.load(), profileId, infraLoader())
        const runtime = runtimeFactory({ infraName: resolved.infraName, infra: resolved.infra, profile: {} })
        const result = await runtime.probe(resolved.target)
        return sendJson(res, 200, { profileId, ...result })
      }
      if (req.method === 'POST' && path === `${ROUTE_PREFIX}/run`) {
        const body = await readBody(req)
        const started = await startRun(body ?? {}, { store, infraLoader, runtimeFactory })
        return sendJson(res, 202, started)
      }
      if (req.method === 'POST' && path === `${ROUTE_PREFIX}/rollback`) {
        const body = await readBody(req)
        return sendJson(res, 202, await startRollback(body ?? {}, { store, infraLoader, runtimeFactory }))
      }
      if (req.method === 'POST' && path === `${ROUTE_PREFIX}/authorized`) {
        const body = await readBody(req)
        const next = setAuthorized(store.load(), body?.hostId, body?.authorized === true)
        store.save(next)
        return sendJson(res, 200, stateView(store.load(), workspaceRegistry))
      }
      if (req.method === 'POST' && path === `${ROUTE_PREFIX}/hosts/forget`) {
        const body = await readBody(req)
        const host = (store.load().hosts ?? []).find(item => item.id === body?.hostId)
        if (!host || host.kind !== 'ssh') return sendJson(res, 400, { error: 'only an ssh host has a pinned key' })
        const knownHostsStore = loadKnownHosts()
        delete knownHostsStore[hostKey(host.host, host.port ?? 22)]
        saveKnownHosts(knownHostsStore)
        return sendJson(res, 200, stateView(store.load(), workspaceRegistry))
      }
      return sendJson(res, 404, { error: `no route for ${req.method} ${path}` })
    } catch (error) {
      return sendJson(res, 500, { error: error.message })
    }
  }
  return server.register({ kind: 'prefix', path: ROUTE_PREFIX, handler })
}
