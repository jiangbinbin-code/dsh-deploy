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
  toEngineProfile,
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
function stateView() {
  const config = loadPageConfig()
  return {
    version: 1,
    // Host rows carry the two facts the page must not infer: whether a host
    // key is pinned, and whether this session may deploy to it at all.
    hosts: (config.hosts ?? []).map(host => {
      const fingerprint = host.kind === 'ssh' ? loadKnownHosts()[hostKey(host.host, host.port ?? 22)] ?? null : null
      return { ...host, fingerprint, trusted: Boolean(fingerprint), authorized: host.authorized === true }
    }),
    profiles: config.profiles,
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

async function startRun(body) {
  const config = loadPageConfig()
  const profileId = body?.profileId
  if (!profileId) throw new Error('profileId is required')
  const host = hostOfProfile(config, profileId)
  if (!host) throw new Error(`profile ${profileId} is not bound to a host`)
  if (!isAuthorized(config, host.id)) throw new Error(`host ${host.name} is not authorized in this session`)
  const { engineProfile, infra, infraName, profile } = toEngineProfile(config, profileId, loadInfra().instances)
  const runId = randomUUID()
  const startedAt = new Date().toISOString()
  const log = []
  const record = { id: runId, profileId, startedAt, stages: [], log }
  activeRuns.set(runId, record)

  const runtime = createInfraRuntime({ infraName, infra, profile: engineProfile })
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
      const current = loadPageConfig()
      savePageConfig(recordRun(current, {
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

async function startRollback(body) {
  const config = loadPageConfig()
  const profileId = body?.profileId
  if (!profileId) throw new Error('profileId is required')
  const host = hostOfProfile(config, profileId)
  if (!host) throw new Error(`profile ${profileId} is not bound to a host`)
  if (!isAuthorized(config, host.id)) throw new Error(`host ${host.name} is not authorized in this session`)
  const { engineProfile, infra, infraName, profile } = toEngineProfile(config, profileId, loadInfra().instances)
  const runId = randomUUID()
  const startedAt = new Date().toISOString()
  const log = []
  activeRuns.set(runId, { id: runId, profileId, startedAt, stages: [], log })
  const runtime = createInfraRuntime({ infraName, infra, profile: engineProfile })
  ;(async () => {
    const summary = await rollbackDeployment({
      profile: engineProfile,
      profileName: profile.name,
      infraRuntime: runtime,
      log: line => log.push(line),
    })
    activeRuns.delete(runId)
    try {
      savePageConfig(recordRun(loadPageConfig(), {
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
export function registerDeployRoutes({ ctx, webServer = null }) {
  const server = webServer ?? (ctx && ctx.webServer)
  if (!server || typeof server.register !== 'function') throw new Error('the host has no web server to mount /deploy on')
  const handler = async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local')
    const path = url.pathname.replace(/\/+$/, '')
    try {
      if (req.method === 'GET' && (path === ROUTE_PREFIX || path === `${ROUTE_PREFIX}/state`)) {
        return sendJson(res, 200, stateView())
      }
      if (req.method === 'PUT' && path === `${ROUTE_PREFIX}/state`) {
        const body = await readBody(req)
        const problems = validateConfig(body ?? {})
        if (problems.length > 0) return sendJson(res, 400, { problems })
        savePageConfig(body)
        return sendJson(res, 200, stateView())
      }
      if (req.method === 'GET' && path === `${ROUTE_PREFIX}/runs`) {
        const config = loadPageConfig()
        return sendJson(res, 200, { runs: config.runs ?? [] })
      }
      if (req.method === 'GET' && path === `${ROUTE_PREFIX}/preflight`) {
        const profileId = url.searchParams.get('profileId')
        if (!profileId) return sendJson(res, 400, { error: 'profileId is required' })
        const resolved = toEngineProfile(loadPageConfig(), profileId, loadInfra().instances)
        const runtime = createInfraRuntime({ infraName: resolved.infraName, infra: resolved.infra, profile: {} })
        const result = await runtime.probe(resolved.target)
        return sendJson(res, 200, { profileId, ...result })
      }
      if (req.method === 'POST' && path === `${ROUTE_PREFIX}/run`) {
        const body = await readBody(req)
        const started = await startRun(body ?? {})
        return sendJson(res, 202, started)
      }
      if (req.method === 'POST' && path === `${ROUTE_PREFIX}/rollback`) {
        const body = await readBody(req)
        return sendJson(res, 202, await startRollback(body ?? {}))
      }
      if (req.method === 'POST' && path === `${ROUTE_PREFIX}/authorized`) {
        const body = await readBody(req)
        const next = setAuthorized(loadPageConfig(), body?.hostId, body?.authorized === true)
        savePageConfig(next)
        return sendJson(res, 200, stateView())
      }
      if (req.method === 'POST' && path === `${ROUTE_PREFIX}/hosts/forget`) {
        const body = await readBody(req)
        const host = (loadPageConfig().hosts ?? []).find(item => item.id === body?.hostId)
        if (!host || host.kind !== 'ssh') return sendJson(res, 400, { error: 'only an ssh host has a pinned key' })
        const store = loadKnownHosts()
        delete store[hostKey(host.host, host.port ?? 22)]
        saveKnownHosts(store)
        return sendJson(res, 200, stateView())
      }
      return sendJson(res, 404, { error: `no route for ${req.method} ${path}` })
    } catch (error) {
      return sendJson(res, 500, { error: error.message })
    }
  }
  return server.register({ kind: 'prefix', path: ROUTE_PREFIX, handler })
}
