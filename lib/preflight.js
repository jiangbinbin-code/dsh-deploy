/**
 * Preflight checks: everything that can be known *before* a deploy starts.
 *
 * A deploy that fails halfway because the bastion session expired or the
 * account is not permitted wastes a build and leaves a half-replaced artifact.
 * These checks run first and report `ok` / `warn` / `fail` per item, so the page
 * can block the button instead of discovering the problem at upload time.
 *
 * @module dsh-deploy/preflight
 */
import { checkHost, hostKey, fingerprintOf } from './known-hosts.js'

export function summarize(checks) {
  const failed = checks.filter(item => item.status === 'fail')
  const warned = checks.filter(item => item.status === 'warn')
  return { ok: failed.length === 0, failed: failed.map(item => item.name), warned: warned.map(item => item.name), checks }
}

/** Checks that need no network: address, credential, pinned key. */
export function sshChecks({ host, port = 22, knownHosts = {}, credentialName, acceptNewHost = false, os }) {
  const checks = []
  checks.push({
    name: '地址',
    status: host ? 'ok' : 'fail',
    detail: host ? `${host}:${port}` : '未填写主机地址',
  })
  checks.push({
    name: '凭据',
    status: credentialName ? 'ok' : 'fail',
    detail: credentialName ? `引用 ${credentialName}` : '未绑定凭据引用',
  })
  if (os !== undefined) {
    checks.push({
      name: '目标系统',
      status: 'ok',
      detail: os === 'windows' ? 'Windows（OpenSSH 直连）' : 'Linux',
    })
  }
  const pinned = knownHosts[hostKey(host, port)]
  if (pinned) {
    checks.push({ name: '主机指纹', status: 'ok', detail: pinned })
  } else {
    checks.push({
      name: '主机指纹',
      status: acceptNewHost ? 'warn' : 'fail',
      detail: acceptNewHost ? '首次连接将记录指纹（TOFU）' : '未记录指纹，且未允许自动接受',
    })
  }
  return checks
}

/**
 * Checks that need a resolved asset: session, visibility, account, protocols.
 * `detail` is the asset detail payload from `/perms/users/self/assets/<id>/`.
 */
export function jumpserverChecks({ sessionUser, asset, detail, accountName }) {
  const checks = []
  checks.push({
    name: '堡垒机会话',
    status: sessionUser ? 'ok' : 'fail',
    detail: sessionUser ? `${sessionUser.name ?? sessionUser.username}` : '会话无效或已过期，需要重新登录',
  })
  checks.push({
    name: '资产可见',
    status: asset ? 'ok' : 'fail',
    detail: asset ? `${asset.name}（${asset.address}）` : '资产不在当前账号的授权列表里',
  })
  const accounts = (detail && detail.permed_accounts) || []
  const account = accounts.find(item => item.name === accountName) ?? accounts.find(item => item.username === accountName)
  checks.push({
    name: '系统账号',
    status: account ? 'ok' : 'fail',
    detail: account ? `${account.name} → ${account.username}` : `未授权账号 ${accountName ?? '(未指定)'}`,
  })
  const protocols = ((detail && detail.permed_protocols) || []).map(item => item.name)
  checks.push({
    name: 'SFTP 协议',
    status: protocols.includes('sftp') ? 'ok' : 'warn',
    detail: protocols.includes('sftp') ? `已授权（落点 ${((detail.permed_protocols.find(item => item.name === 'sftp') || {}).setting || {}).sftp_home ?? '/tmp'}）` : '未授权 SFTP，只能执行命令',
  })
  return checks
}

/** Which host key the page should show for an ssh host. */
export function fingerprintFor(knownHosts, host, port = 22) {
  return knownHosts[hostKey(host, port)] ?? null
}

export { checkHost, fingerprintOf }
