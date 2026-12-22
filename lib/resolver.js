/**
 * Workspace-first resolution for the agent-facing one-click deployment tools.
 *
 * The deployment page owns workspace-bound profiles in `$DSH_HOME/deploy/page.json`
 * (`profile.workspaceId`, falling back to `profile.projectRoot` for older files).
 * Tools resolve the calling session's workspace through the DSH workspace
 * registry, then select the unique profile for the requested environment.
 * Every ambiguous or missing case fails closed with an actionable message.
 *
 * @module dsh-deploy/resolver
 */
import { UNLINKED_WORKSPACE_ID, workspaceIdForProfile } from './page-store.js'

export const ENVIRONMENTS = ['test', 'prod']
export const DEFAULT_ENV = 'test'

export function normalizedPath(path) {
  return String(path ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLocaleLowerCase()
}

/** Missing environment means the safe default, `test`. */
export function normalizeEnv(env) {
  if (env === undefined || env === null || env === '') return DEFAULT_ENV
  if (env !== 'test' && env !== 'prod') throw new Error(`env must be "test" or "prod" (got "${env}")`)
  return env
}

function sessionIdsOf(workspace) {
  const ids = workspace?.sessionIds
  return Array.isArray(ids) ? ids : []
}

/**
 * Resolve the calling workspace.
 * Order: explicit project path (a registered workspace when one owns that path)
 * → session membership in the registry. Never guesses from the host process cwd.
 *
 * @param {{ workspaces?: any[], sessionId?: string, project?: string }} options
 * @returns {{ id: string | null, title: string | null, path: string }}
 */
export function resolveWorkspace({ workspaces = [], sessionId, project } = {}) {
  const list = Array.isArray(workspaces) ? workspaces : []
  if (project) {
    const path = normalizedPath(project)
    const byPath = list.find(ws => normalizedPath(ws.path) === path)
    if (byPath) return { id: byPath.id, title: byPath.title ?? null, path: byPath.path }
    // Unregistered directory supplied explicitly: path-only identity, matched by projectRoot below.
    return { id: null, title: null, path: project }
  }
  if (sessionId) {
    const bySession = list.find(ws => sessionIdsOf(ws).includes(sessionId))
    if (bySession) return { id: bySession.id, title: bySession.title ?? null, path: bySession.path }
    throw new Error('无法确定当前会话所属工作区：workspaceRegistry 中没有该会话的工作区记录，请显式传入 project（项目根目录）')
  }
  throw new Error('无法确定当前工作区：缺少会话上下文（sessionId）与显式 project')
}

/** Profiles bound to one workspace; unlinked legacy profiles never match. */
export function profilesForWorkspace(config, workspaces = [], workspace) {
  const profiles = Array.isArray(config?.profiles) ? config.profiles : []
  if (!workspace) return []
  if (workspace.id) {
    return profiles.filter(profile => workspaceIdForProfile(profile, workspaces) === workspace.id)
  }
  const path = normalizedPath(workspace.path)
  return profiles.filter(profile => normalizedPath(profile.projectRoot) === path)
}

function describeCandidates(items) {
  if (items.length === 0) return '（无）'
  return items.map(profile => `${profile.id} / ${profile.name} [${profile.env}]`).join('、')
}

/**
 * Pick the one profile a one-click deployment should use.
 * - `profile` (id or name) is an explicit override, still confined to the workspace.
 * - Otherwise `env` (default test) must match exactly one workspace profile.
 *
 * @returns {{ workspace: any, profile: any, env: string }}
 */
export function selectProfile({ config, workspaces = [], workspace, env, profile: requested } = {}) {
  const all = profilesForWorkspace(config, workspaces, workspace)
  const label = workspace.id
    ? `${workspace.title ?? workspace.id} [${workspace.id}] ${workspace.path ?? ''}`.trim()
    : String(workspace.path)
  if (requested !== undefined && requested !== null && requested !== '') {
    const match = all.find(item => item.id === requested || item.name === requested)
    if (!match) {
      throw new Error(`工作区 ${label} 没有名为 "${requested}" 的部署配置；该工作区可用配置：${describeCandidates(all)}`)
    }
    if (env !== undefined && env !== null && env !== '' && normalizeEnv(env) !== match.env) {
      throw new Error(`部署配置 ${match.name} 属于 ${match.env} 环境，与指定的 env="${env}" 不一致`)
    }
    return { workspace, profile: match, env: match.env }
  }
  const wanted = normalizeEnv(env)
  const matches = all.filter(item => item.env === wanted)
  if (matches.length === 0) {
    const existing = all.length > 0 ? `该工作区已有配置：${describeCandidates(all)}` : '该工作区还没有任何部署配置'
    throw new Error(`工作区 ${label} 没有 ${wanted} 环境的一键部署配置；${existing}。请在「部署管理」页为该工作区添加 ${wanted} 环境的配置后重试。`)
  }
  if (matches.length > 1) {
    throw new Error(`工作区 ${label} 的 ${wanted} 环境有多个部署配置，无法自动选择：${describeCandidates(matches)}。请明确指定 profile。`)
  }
  return { workspace, profile: matches[0], env: wanted }
}

/**
 * Same gates the page's run route enforces: an authorized host, and the
 * explicit production confirmation word for a prod profile.
 */
export function assertDeployable(config, profile, { confirm } = {}) {
  const host = (config.hosts ?? []).find(item => item.id === profile.hostId)
  if (!host) throw new Error(`部署配置 ${profile.name} 绑定的主机 ${profile.hostId} 不存在`)
  if (host.authorized !== true) {
    throw new Error(`主机 ${host.name ?? host.id} 尚未授权部署；请用户先在「部署管理」页授权该主机后重试`)
  }
  if (profile.env === 'prod' && confirm !== 'prod') {
    throw new Error(`部署配置 ${profile.name} 是生产环境；只有用户明确指定生产部署时才可执行，并需传入 confirm="prod"`)
  }
  return host
}

export { UNLINKED_WORKSPACE_ID }
