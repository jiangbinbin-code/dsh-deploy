/**
 * Browser half of dsh-deploy — the deployment page in the main panel, reached
 * from the sidebar row placed after the task board.
 *
 * The layout follows docs/prototype/deploy-page.html one-for-one:
 *   top bar  : profile · environment · transport · preflight state · dry-run · actions
 *   left rail: deployment configs (+new), hosts with authorization, recent runs
 *   centre   : 1 build & artifact · 2 transport · 3 release · 4 verify · 5 safety
 *   right    : run panel — preflight checks, stages, live log, history
 *
 * Plain JavaScript on purpose: it uses the React instance from the browser
 * module table, so no bundler is involved.
 */
window.__ModuleLoader__.load({
  id: 'dsh-deploy',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const PANEL_ID = 'dsh-deploy'
    const PANEL_ORDER = 60

    const C = {
      border: 'var(--dsh-border, #e4e8ee)',
      muted: '0.65',
      panel: 'var(--dsh-panel, #fff)',
    }

    const S = {
      app: { display: 'grid', gridTemplateRows: 'auto 1fr', height: '100%', minHeight: 0, font: '13px/1.5 system-ui, sans-serif' },
      top: { display: 'flex', alignItems: 'center', gap: 10, padding: '10px 16px', borderBottom: `1px solid ${C.border}` },
      body: { display: 'grid', gridTemplateColumns: '228px minmax(0,1fr) 344px', gap: 12, padding: 12, minHeight: 0, overflow: 'hidden' },
      card: { border: `1px solid ${C.border}`, borderRadius: 10, background: C.panel, minHeight: 0, display: 'flex', flexDirection: 'column' },
      cardHead: { padding: '9px 12px', borderBottom: `1px solid ${C.border}`, fontWeight: 600, fontSize: 12 },
      section: { padding: '12px 14px', borderBottom: `1px solid ${C.border}` },
      sectionLast: { padding: '12px 14px' },
      sectionTitle: { display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600, fontSize: 12.5, marginBottom: 4 },
      hint: { fontSize: 11.3, opacity: 0.6, marginBottom: 10, marginLeft: 26 },
      idx: { width: 18, height: 18, borderRadius: 5, background: 'rgba(127,127,127,.14)', fontSize: 10.5, display: 'grid', placeItems: 'center' },
      grid2: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0,1fr))', gap: '8px 12px' },
      grid3: { display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0,1fr))', gap: '8px 12px' },
      lbl: { fontSize: 11.5, opacity: C.muted, display: 'block', marginBottom: 3 },
      input: { height: 28, width: '100%', border: '1px solid var(--dsh-border, #d3d9e2)', borderRadius: 6, padding: '0 8px', font: 'inherit', background: 'transparent', color: 'inherit' },
      btn: { height: 28, padding: '0 12px', borderRadius: 6, border: '1px solid var(--dsh-border, #d3d9e2)', background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit' },
      btnSmall: { height: 22, padding: '0 8px', borderRadius: 6, border: `1px solid ${C.border}`, background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit', fontSize: 11 },
      primary: { height: 28, padding: '0 14px', borderRadius: 6, border: '1px solid #2563eb', background: '#2563eb', color: '#fff', cursor: 'pointer', font: 'inherit', fontWeight: 600 },
      chip: { padding: '1px 8px', borderRadius: 999, background: 'rgba(127,127,127,.12)', fontSize: 11, whiteSpace: 'nowrap' },
      row: { display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', borderRadius: 6, cursor: 'pointer', fontSize: 12.5 },
      log: { margin: 0, padding: 10, overflow: 'auto', background: '#0f1520', color: '#c8d3e4', font: '11.5px/1.6 ui-monospace, Consolas, monospace', whiteSpace: 'pre-wrap', flex: 1, borderRadius: '0 0 10px 10px' },
      cmd: { display: 'grid', gridTemplateColumns: '18px 1fr 22px', alignItems: 'center', gap: 6, marginBottom: 6 },
      modalWrap: { position: 'fixed', inset: 0, background: 'rgba(16,24,40,.45)', display: 'grid', placeItems: 'center', zIndex: 50 },
      modal: { width: 420, background: C.panel, borderRadius: 12, padding: '18px 20px 16px', boxShadow: '0 20px 50px rgba(16,24,40,.25)' },
      modalTitle: { margin: '0 0 6px', fontSize: 14 },
      modalText: { margin: '0 0 12px', fontSize: 12, opacity: 0.72, lineHeight: 1.6 },
      warnBox: { background: 'rgba(198,40,40,.10)', color: '#c62828', borderRadius: 8, padding: '9px 11px', fontSize: 11.8, marginBottom: 12 },
    }

    // ---------------------------------------------------------------- helpers

    function parseEnv(text) {
      const out = {}
      for (const part of String(text || '').split(',')) {
        const trimmed = part.trim()
        if (trimmed.length === 0) continue
        const at = trimmed.indexOf('=')
        if (at <= 0) continue
        out[trimmed.slice(0, at).trim()] = trimmed.slice(at + 1).trim()
      }
      return out
    }

    function formatEnv(value) {
      return Object.entries(value || {}).map(([key, item]) => `${key}=${item}`).join(', ')
    }

    function hostSystemLabel(host) {
      return host && host.kind === 'ssh' && host.os === 'windows' ? ' · Windows' : ''
    }

    function displayRemotePath(profile, host) {
      const dir = profile.remoteDir || '未设置目录'
      const name = profile.fileName || ''
      if (!name) return dir
      if (host && host.kind === 'ssh' && host.os === 'windows') {
        return `${dir.replace(/[\\/]+$/, '')}\\${name}`
      }
      return `${dir.replace(/\/+$/, '')}/${name}`
    }

    async function api(path, options) {
      const res = await fetch(path, { credentials: 'same-origin', headers: { 'content-type': 'application/json' }, ...options })
      const text = await res.text()
      const json = text ? JSON.parse(text) : null
      if (!res.ok) throw new Error((json && (json.error || (json.problems || []).join('; '))) || res.statusText)
      return json
    }

    function Field({ label, value, onChange, placeholder, type = 'text' }) {
      return h('div', { style: { marginBottom: 8 } },
        h('label', { style: S.lbl }, label),
        h('input', { style: S.input, type, value: value ?? '', placeholder, onChange: event => onChange(event.target.value) }))
    }

    function Picker({ label, value, options, onChange }) {
      return h('div', { style: { marginBottom: 8 } },
        h('label', { style: S.lbl }, label),
        h('select', { style: S.input, value: value ?? '', onChange: event => onChange(event.target.value) },
          options.map(option => h('option', { key: option.value, value: option.value }, option.label))))
    }

    // ------------------------------------------------------------- components

    function ConfigList({ profiles, selectedId, onSelect, onNew, onEdit, onDelete }) {
      return h('div', { style: S.card },
        h('div', { style: S.cardHead }, `部署配置 ${profiles.length}`),
        h('div', { style: { overflow: 'auto', padding: 6 } },
          profiles.length === 0 ? h('div', { style: { padding: 12, opacity: 0.65, fontSize: 11.5 } }, '当前工作区还没有配置。') : null,
          profiles.map(profile => h('div', {
            key: profile.id,
            style: { ...S.row, background: profile.id === selectedId ? 'rgba(37,99,235,.10)' : 'transparent', flexWrap: 'wrap' },
            onClick: () => onSelect(profile.id),
          },
          h('span', { style: { flex: 1, minWidth: 105 } }, profile.name),
          h('span', { style: { ...S.chip, background: profile.env === 'prod' ? 'rgba(198,40,40,.15)' : 'rgba(127,127,127,.12)' } },
            profile.env === 'prod' ? '生产' : '测试'),
          h('button', { style: S.btnSmall, onClick: event => { event.stopPropagation(); onEdit(profile) } }, '编辑'),
          h('button', { style: { ...S.btnSmall, color: '#c62828' }, onClick: event => { event.stopPropagation(); onDelete(profile) } }, '删除')))),
        h('div', { style: { padding: 6, borderTop: `1px solid ${C.border}` } },
          h('button', { style: { ...S.btn, width: '100%' }, onClick: onNew, disabled: !onNew }, '＋ 新增配置')))
    }

    function HostList({ hosts, checks, checking, onProbe }) {
      return h('div', { style: { ...S.card, marginTop: 12 } },
        h('div', { style: S.cardHead }, '主机状态监控', h('span', { style: { marginLeft: 'auto', opacity: 0.6, fontSize: 10.5 } }, '仅检测连接，不执行部署')),
        h('div', { style: { overflow: 'auto', padding: 6 } },
          hosts.length === 0 ? h('div', { style: { padding: 9, opacity: 0.65, fontSize: 11.5 } }, '当前工作区尚无已配置主机。') : null,
          hosts.map(item => {
            const result = checks[item.id]
            const status = checking === item.id ? '检测中' : !result ? '未检测' : result.ok ? '可通信' : '不可通信'
            const color = checking === item.id || (!result) ? '#b25e09' : result.ok ? '#0f9d58' : '#c62828'
            const address = item.kind === 'ssh' ? `${item.host}:${item.port ?? 22}${hostSystemLabel(item)}` : `${item.infra} · ${item.asset}/${item.account}`
            return h('div', { key: item.id, style: { padding: '7px 8px', borderBottom: `1px solid ${C.border}` } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 7, fontSize: 12 } },
                h('b', { style: { flex: 1 } }, item.name),
                h('span', { style: { color, fontSize: 11, fontWeight: 600 } }, `● ${status}`)),
              h('div', { style: { fontSize: 10.8, opacity: 0.65, margin: '2px 0 5px' } }, address,
                result && result.checkedAt ? ` · ${new Date(result.checkedAt).toLocaleTimeString()}` : '',
                result && result.error ? ` · ${result.error}` : ''),
              h('button', { style: S.btnSmall, disabled: checking === item.id, onClick: () => onProbe(item.id) }, checking === item.id ? '正在检测…' : '检测通信'))
          })))
    }

    function ConfigEditor({ draft, workspaces, infra, onChange, onSave, onCancel, busy, error }) {
      const patch = value => onChange({ ...draft, ...value })
      const profile = draft.profile
      const host = draft.host
      const patchProfile = value => patch({ profile: { ...profile, ...value } })
      const patchHost = value => patch({ host: { ...host, ...value } })
      const changeKind = value => {
        const next = { ...draft, host: { ...host, kind: value, ...(value === 'jumpserver' ? { os: 'linux' } : {}) } }
        if (value === 'jumpserver' && (profile.startCmd === 'start.bat' || !profile.startCmd)) {
          next.profile = { ...profile, startCmd: './start.sh' }
        }
        onChange(next)
      }
      const changeOs = value => {
        const next = { ...draft, host: { ...host, os: value } }
        const defaultLike = !profile.startCmd || profile.startCmd === './start.sh' || profile.startCmd === 'start.bat'
        if (defaultLike) next.profile = { ...profile, startCmd: value === 'windows' ? 'start.bat' : './start.sh' }
        onChange(next)
      }
      const windowsHost = host.kind === 'ssh' && host.os === 'windows'
      return h('div', { style: { ...S.card, overflow: 'auto', padding: 16 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 } },
          h('div', { style: { flex: 1 } },
            h('div', { style: { fontWeight: 700, fontSize: 15 } }, draft.isNew ? '新增部署配置' : `编辑配置 · ${profile.name}`),
            h('div', { style: { fontSize: 11, opacity: 0.65 } }, '配置保存在当前工作区，保存前不会影响部署')),
          h('button', { style: S.btn, onClick: onCancel }, '取消'),
          h('button', { style: S.primary, disabled: busy, onClick: onSave }, busy ? '保存中…' : '保存配置')),
        error ? h('div', { style: { color: '#c62828', padding: '7px 9px', background: 'rgba(198,40,40,.08)', borderRadius: 6, marginBottom: 10, fontSize: 11.5 } }, error) : null,
        h('div', { style: { ...S.section, padding: 0 } },
          h('div', { style: S.sectionTitle }, h('span', { style: S.idx }, '1'), '工作区与基本信息'),
          h('div', { style: S.grid2 },
            h(Field, { label: '配置名称', value: profile.name, onChange: value => patchProfile({ name: value }), placeholder: '例如：订单服务测试环境' }),
            h(Picker, { label: '工作区', value: profile.workspaceId, options: [...workspaces.map(workspace => ({ value: workspace.id, label: `${workspace.title} · ${workspace.path}` })), { value: '__unlinked__', label: '未关联工作区（手动填写目录）' }], onChange: value => {
              const workspace = workspaces.find(item => item.id === value)
              patch({ profile: { ...profile, workspaceId: value, projectRoot: workspace?.path ?? (value === '__unlinked__' ? profile.projectRoot : '') } })
            } }),
            h(Field, { label: '构建工作目录', value: profile.projectRoot, onChange: value => patchProfile({ projectRoot: value }), placeholder: '默认使用所选工作区路径' }),
            h(Picker, { label: '环境', value: profile.env, options: [{ value: 'test', label: '测试' }, { value: 'prod', label: '生产（部署需确认）' }], onChange: value => patchProfile({ env: value }) }))),
        h('div', { style: { ...S.section, padding: 0, marginTop: 14 } },
          h('div', { style: S.sectionTitle }, h('span', { style: S.idx }, '2'), '连接方式'),
          h('div', { style: S.grid2 },
            h(Picker, { label: '连接方式', value: host.kind, options: [{ value: 'ssh', label: 'SSH 直连' }, { value: 'jumpserver', label: 'JumpServer 堡垒机' }], onChange: changeKind }),
            h(Field, { label: '连接名称', value: host.name, onChange: value => patchHost({ name: value }), placeholder: profile.name || '主机/资产名称' }),
            host.kind === 'ssh'
              ? h(React.Fragment, null,
                h(Picker, { label: '操作系统', value: host.os === 'windows' ? 'windows' : 'linux', options: [{ value: 'linux', label: 'Linux' }, { value: 'windows', label: 'Windows（OpenSSH Server）' }], onChange: changeOs }),
                h(Field, { label: '服务器地址', value: host.host, onChange: value => patchHost({ host: value }), placeholder: '10.0.0.10' }),
                h(Field, { label: 'SSH 端口', value: host.port, onChange: value => patchHost({ port: Number(value) || 22 }), placeholder: '22' }),
                h(Field, { label: '登录用户名', value: host.username, onChange: value => patchHost({ username: value }), placeholder: 'deploy' }),
                h(Field, { label: 'SSH 密码（保存时写入本机凭据库）', type: 'password', value: host.password ?? '', onChange: value => patchHost({ password: value }), placeholder: '新主机必填；编辑时留空沿用已保存密码' }),
                h('div', { style: { gridColumn: '1 / -1', fontSize: 10.8, opacity: 0.65, marginTop: -4, marginBottom: 8 } }, '直接输入 SSH 密码即可；密码只保存到本机凭据库，部署配置自动关联，不需要设置凭据引用名。若此主机此前检测提示凭据缺失，请重新输入密码并保存。'))
              : h(React.Fragment, null,
                h(Picker, { label: '堡垒机实例', value: host.infra, options: infra.filter(item => item.kind === 'jumpserver').map(item => ({ value: item.name, label: `${item.name} · ${item.address}` })), onChange: value => patchHost({ infra: value }) }),
                h(Field, { label: '堡垒机资产', value: host.asset, onChange: value => patchHost({ asset: value }), placeholder: '资产名称或地址' }),
                h(Field, { label: '资产账号', value: host.account, onChange: value => patchHost({ account: value }), placeholder: 'deploy' }))),
          h('div', { style: { ...S.hint, marginTop: 8 } }, windowsHost
            ? 'Windows 走 SSH 直连：服务器需启用 OpenSSH Server。启动命令只填 .ps1 / .bat / .cmd 脚本路径（可相对远端目录），脚本负责在后台启动服务并返回。'
            : '通信检测只确认连接是否建立，不会执行远端命令、自动授权或接受新 SSH 指纹。')),
        h('div', { style: { ...S.section, padding: 0, marginTop: 14 } },
          h('div', { style: S.sectionTitle }, h('span', { style: S.idx }, '3'), '构建与产物'),
          (profile.build ?? []).map((step, index) => h('div', { key: index, style: S.cmd },
            h('span', { style: { opacity: 0.5 } }, String(index + 1)),
            h('input', { style: S.input, value: step.run ?? '', placeholder: 'mvn clean package -DskipTests', onChange: event => patchProfile({ build: profile.build.map((item, at) => at === index ? { ...item, run: event.target.value } : item) }) }),
            h('button', { style: S.btnSmall, onClick: () => patchProfile({ build: profile.build.filter((_, at) => at !== index) }) }, '×'))),
          h('button', { style: { ...S.btn, margin: '6px 0 10px' }, onClick: () => patchProfile({ build: [...(profile.build ?? []), { kind: 'command', run: '' }] }) }, '＋ 添加构建命令'),
          h('div', { style: S.grid2 },
            h(Field, { label: '产物路径', value: profile.artifact, onChange: value => patchProfile({ artifact: value }), placeholder: 'target/app.jar' }),
            h(Field, { label: '环境变量（K=V，逗号分隔）', value: formatEnv(profile.envVars), onChange: value => patchProfile({ envVars: parseEnv(value) }), placeholder: 'JAVA_HOME=C:\\jdk-17' }))),
        h('div', { style: { ...S.section, padding: 0, marginTop: 14 } },
          h('div', { style: S.sectionTitle }, h('span', { style: S.idx }, '4'), '部署目标与验证'),
          h('div', { style: S.grid3 },
            h(Field, { label: '远端目录', value: profile.remoteDir, onChange: value => patchProfile({ remoteDir: value }), placeholder: windowsHost ? 'C:\\apps\\app' : '/opt/app' }),
            h(Field, { label: '文件名', value: profile.fileName, onChange: value => patchProfile({ fileName: value }), placeholder: 'app.jar' }),
            h(Field, { label: '分片大小（MB）', value: profile.chunkSizeMB, onChange: value => patchProfile({ chunkSizeMB: Number(value) || 0 }) }),
            h(Field, { label: '启动命令', value: profile.startCmd, onChange: value => patchProfile({ startCmd: value }), placeholder: windowsHost ? 'start.bat 或 start.ps1' : './start.sh' }),
            h(Field, { label: '进程关键字', value: profile.processKeyword, onChange: value => patchProfile({ processKeyword: value }), placeholder: 'app.jar' }),
            h(Field, { label: '轮询超时（秒）', value: profile.pollTimeout, onChange: value => patchProfile({ pollTimeout: Number(value) || 0 }) }),
            h(Picker, { label: '验证方式', value: profile.verify?.kind ?? 'process', options: [{ value: 'process', label: '新进程 PID' }, { value: 'port', label: '端口探活' }, { value: 'http', label: 'HTTP 探活' }], onChange: value => patchProfile({ verify: { ...(profile.verify ?? {}), kind: value } }) }),
            profile.verify?.kind === 'http' ? h(Field, { label: '健康检查 URL', value: profile.verify.url, onChange: value => patchProfile({ verify: { ...profile.verify, url: value } }), placeholder: 'http://127.0.0.1:8080/health' }) : null,
            profile.verify?.kind === 'port' ? h(Field, { label: '健康检查端口', value: profile.verify.port, onChange: value => patchProfile({ verify: { ...profile.verify, port: Number(value) || 0 } }), placeholder: '8080' }) : null)))
    }

    function ConfigSummary({ profile, host, authorized, onEdit, onAuthorize }) {
      if (!profile) return h('div', { style: { ...S.card, padding: 24, display: 'grid', placeItems: 'center', textAlign: 'center' } },
        h('div', null, h('div', { style: { fontSize: 22, opacity: 0.4 } }, '⇧'),
          h('b', null, '当前工作区还没有部署配置'),
          h('p', { style: { opacity: 0.65, fontSize: 11.5 } }, '点击左侧「新增配置」，选择 SSH 直连或 JumpServer，并填写构建与发布信息。')))
      return h('div', { style: { ...S.card, overflow: 'auto', padding: 16 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          h('div', { style: { flex: 1 } }, h('div', { style: { fontSize: 15, fontWeight: 700 } }, profile.name),
            h('div', { style: { fontSize: 11, opacity: 0.65 } }, `${host?.kind === 'ssh' ? 'SSH 直连' : 'JumpServer 堡垒机'}${hostSystemLabel(host)} · ${profile.env === 'prod' ? '生产' : '测试'}`)),
          h('button', { style: S.btn, onClick: onEdit }, '编辑配置')),
        h('div', { style: { ...S.section, marginTop: 16 } }, h('b', null, '工作区'), h('div', { style: { opacity: 0.7, marginTop: 4, fontSize: 11.5 } }, profile.projectRoot)),
        h('div', { style: S.section }, h('b', null, '连接目标'), h('div', { style: { opacity: 0.7, marginTop: 4, fontSize: 11.5 } }, host ? host.kind === 'ssh' ? `${host.username || ''}@${host.host}:${host.port ?? 22}${hostSystemLabel(host)}` : `${host.infra} · ${host.asset}/${host.account}` : '未绑定连接')),
        h('div', { style: S.section }, h('b', null, '构建与产物'), h('div', { style: { opacity: 0.7, marginTop: 4, fontSize: 11.5 } },
          `${(profile.build ?? []).map(step => step.run).filter(Boolean).join(' → ') || '未设置构建命令'} · ${profile.artifact || '未指定产物'}`)),
        h('div', { style: S.section }, h('b', null, '远端发布'), h('div', { style: { opacity: 0.7, marginTop: 4, fontSize: 11.5 } }, `${displayRemotePath(profile, host)} · ${profile.startCmd || '未设置启动命令'}`)),
        h('div', { style: { ...S.section, borderBottom: 0 } },
          h('b', null, '部署授权'),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 } },
            h('span', { style: { ...S.chip, background: authorized ? 'rgba(15,157,88,.15)' : 'rgba(198,40,40,.12)' } }, authorized ? '本会话已授权部署' : '本会话尚未授权部署'),
            !authorized && host ? h('button', { style: S.btnSmall, onClick: () => onAuthorize(host.id, true) }, '授权本会话') : null),
          h('div', { style: { opacity: 0.6, fontSize: 10.8, marginTop: 6 } }, '授权是独立的部署安全门槛；主机可通信并不代表已允许部署。')))
    }

    function RunHistory({ runs, expandedId, onToggle }) {
      return h('div', { style: S.card },
        h('div', { style: S.cardHead }, '最近运行'),
        h('div', { style: { overflow: 'auto', maxHeight: 150 } },
          runs.slice(0, 6).map(run => h('div', { key: run.id },
            h('div', { style: { ...S.row, fontSize: 11.8 }, onClick: () => onToggle(run.id) },
              h('span', { style: { width: 12 } }, run.ok === false ? '✕' : run.ok ? '✓' : '·'),
              h('span', { style: { flex: 1 } }, `${run.profileName || run.profileId}${run.kind === 'rollback' ? '（回滚）' : ''}`),
              h('span', { style: { opacity: 0.6 } }, run.summary && run.summary.durationSeconds ? `${run.summary.durationSeconds}s` : '')),
            expandedId === run.id && run.summary
              ? h('div', { style: { padding: '2px 10px 8px', fontSize: 11.3, opacity: 0.75 } },
                run.summary.failedAt ? `失败于：${run.summary.failedAt}` : run.summary.ok ? '成功' : '未完成',
                run.summary.artifact ? ` · ${run.summary.artifact.file} · ${String(run.summary.artifact.sha256).slice(0, 12)}…` : '',
                run.summary.startedAt ? ` · ${run.summary.startedAt}` : '')
              : null))))
    }

    function Preflight({ preflight }) {
      const body = !preflight
        ? h('div', { style: { opacity: 0.6, fontSize: 11.5 } }, '选择配置后自动预检')
        : (preflight.checks || []).map((check, index) => h('div', {
          key: index,
          style: { display: 'flex', gap: 8, fontSize: 11.8, padding: '2px 0' },
        },
        h('span', { style: { width: 12, color: check.status === 'fail' ? '#c62828' : check.status === 'warn' ? '#b25e09' : '#0f9d58' } },
          check.status === 'fail' ? '✕' : check.status === 'warn' ? '!' : '✓'),
        h('span', { style: { width: 76, opacity: 0.8 } }, check.name),
        h('span', { style: { flex: 1, opacity: 0.75 } }, check.detail)))
      return h('div', { style: S.card },
        h('div', { style: S.cardHead }, '预检'),
        h('div', { style: { padding: '8px 12px' } }, body))
    }

    function RunPanel({ running, lastRun, log }) {
      const stages = (running && running.stages) || (lastRun && lastRun.stages) || []
      return h('div', { style: { ...S.card, flex: 1 } },
        h('div', { style: S.cardHead }, running ? `运行中 · ${running.id.slice(0, 8)}` : '阶段与日志'),
        h('div', { style: { padding: '8px 12px', maxHeight: 150, overflow: 'auto' } },
          stages.length === 0 ? h('div', { style: { opacity: 0.6, fontSize: 11.5 } }, '还没有运行记录') : null,
          stages.map((stage, index) => h('div', { key: index, style: { display: 'flex', gap: 8, fontSize: 12, padding: '2px 0' } },
            h('span', { style: { width: 14 } }, stage.status === 'ok' ? '✓' : stage.status === 'failed' ? '✕' : '·'),
            h('span', { style: { flex: 1 } }, stage.name),
            h('span', { style: { opacity: 0.6, fontSize: 11 } }, stage.status)))),
        h('pre', { style: { ...S.log, maxHeight: 200 } }, log.join('\n') || '(暂无日志)'))
    }

    function ProdConfirm({ profile, host, confirmText, onText, onCancel, onConfirm, busy }) {
      return h('div', { style: S.modalWrap },
        h('div', { style: S.modal },
          h('h3', { style: S.modalTitle }, '部署到生产环境'),
          h('p', { style: S.modalText }, `将覆盖 ${displayRemotePath(profile, host)} 并重启服务，过程中会有短暂中断。`),
          h('div', { style: S.warnBox }, '生产环境部署会保留 .bak 备份，回滚需手动执行。'),
          h('div', { style: { marginBottom: 12 } },
            h('label', { style: S.lbl }, '输入确认词 DEPLOY-PROD'),
            h('input', {
              style: S.input,
              value: confirmText,
              placeholder: 'DEPLOY-PROD',
              onChange: event => onText(event.target.value),
            })),
          h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8 } },
            h('button', { style: S.btn, onClick: onCancel }, '取消'),
            h('button', {
              style: { ...S.primary, opacity: confirmText === 'DEPLOY-PROD' && !busy ? 1 : 0.5 },
              disabled: confirmText !== 'DEPLOY-PROD' || busy,
              onClick: onConfirm,
            }, '确认部署'))))
    }

    // ------------------------------------------------------------------ page

    function DeployPage() {
      const [state, setState] = React.useState(null)
      const [selectedId, setSelectedId] = React.useState(null)
      const [workspaceId, setWorkspaceId] = React.useState(null)
      const [preflight, setPreflight] = React.useState(null)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [dryRun, setDryRun] = React.useState(false)
      const [expandedRun, setExpandedRun] = React.useState(null)
      const [confirming, setConfirming] = React.useState(null)
      const [confirmText, setConfirmText] = React.useState('')
      const [draft, setDraft] = React.useState(null)
      const [draftChanged, setDraftChanged] = React.useState(false)
      const [hostChecks, setHostChecks] = React.useState({})
      const [checkingHost, setCheckingHost] = React.useState(null)

      const refresh = React.useCallback(async () => {
        try {
          const next = await api('/deploy/state')
          setState(current => (draft && current ? current : next))
          setWorkspaceId(current => current ?? (next.workspaces[0] && next.workspaces[0].id) ?? '__unlinked__')
          setSelectedId(id => id ?? (next.profiles[0] && next.profiles[0].id) ?? null)
          setError('')
        } catch (cause) {
          setError(String(cause.message || cause))
        }
      }, [Boolean(draft)])

      React.useEffect(() => {
        refresh()
        const timer = setInterval(refresh, 4000)
        return () => clearInterval(timer)
      }, [refresh])

      React.useEffect(() => {
        if (!selectedId || draft) {
          setPreflight(null)
          return
        }
        let alive = true
        api(`/deploy/preflight?profileId=${encodeURIComponent(selectedId)}`)
          .then(result => { if (alive) setPreflight(result) })
          .catch(cause => {
            if (alive) setPreflight({ ok: false, failed: ['预检'], checks: [{ name: '预检', status: 'fail', detail: String(cause.message || cause) }] })
          })
        return () => { alive = false }
      }, [selectedId, Boolean(draft)])

      const workspaces = (state && state.workspaces) || []
      const unlinked = (state && state.profiles || []).some(item => item.workspaceId === '__unlinked__')
      const workspaceOptions = [...workspaces, ...(unlinked ? [{ id: '__unlinked__', title: '未关联工作区', path: '' }] : [])]
      const workspaceProfiles = (state && state.profiles || []).filter(item => item.workspaceId === workspaceId)
      const profile = workspaceProfiles.find(item => item.id === selectedId) || null
      const host = state && profile ? state.hosts.find(item => item.id === profile.hostId) : null
      const monitorHosts = state ? state.hosts.filter(item => workspaceProfiles.some(profileItem => profileItem.hostId === item.id)) : []
      const authorized = Boolean(host && host.authorized)
      const running = state && state.runs.find(run => run.running && run.profileId === selectedId)
      const profileRuns = state ? state.runs.filter(run => workspaceProfiles.some(profileItem => profileItem.id === run.profileId)) : []
      const lastRun = profileRuns[0]
      const log = (running && running.logTail) || (lastRun && lastRun.logTail) || []

      React.useEffect(() => {
        if (!profile && workspaceProfiles.length > 0) setSelectedId(workspaceProfiles[0].id)
        if (profile && profile.workspaceId !== workspaceId) setSelectedId(workspaceProfiles[0]?.id ?? null)
      }, [workspaceId, workspaceProfiles.length, profile && profile.id])

      function makeDraft(item = null) {
        if (!state) return
        const workspace = workspaces.find(value => value.id === workspaceId)
        if (!item && !workspace && workspaceId !== '__unlinked__') {
          setError('请先在 DSH 中创建或选择工作区。')
          return
        }
        const priorHost = item ? state.hosts.find(value => value.id === item.hostId) : null
        const nextProfile = item
          ? JSON.parse(JSON.stringify(item))
          : {
              id: `p-${Date.now().toString(36)}`, name: '', workspaceId: workspace?.id ?? '__unlinked__', hostId: '', env: 'test',
              projectRoot: workspace?.path ?? '', build: [], artifact: '', remoteDir: '', fileName: '', startCmd: './start.sh',
              processKeyword: '', chunkSizeMB: 100, pollTimeout: 300, verify: { kind: 'process' }, envVars: {},
            }
        const nextHost = priorHost
          ? JSON.parse(JSON.stringify(priorHost))
          : { id: '', name: '', kind: 'ssh', os: 'linux', host: '', port: 22, username: '', credential: '', infra: state.infra?.find(value => value.kind === 'jumpserver')?.name ?? '', asset: '', account: '' }
        setDraft({ isNew: !item, profile: nextProfile, host: nextHost })
        setDraftChanged(false)
        setError('')
      }

      function cancelDraft() {
        if (draftChanged && !window.confirm('配置尚未保存，确定丢弃本次修改吗？')) return
        setDraft(null)
        setDraftChanged(false)
      }

      async function saveDraft() {
        if (!state || !draft) return
        const { profile: editedProfile, host: editedHost } = draft
        if (!editedProfile.name.trim() || !editedProfile.workspaceId || !editedProfile.projectRoot.trim() || !editedProfile.artifact.trim() || !editedProfile.remoteDir.trim()) {
          setError('请填写配置名称、工作区、构建目录、产物路径和远端目录。')
          return
        }
        if (editedHost.kind === 'ssh' && !editedHost.host.trim()) {
          setError('请填写 SSH 服务器地址。')
          return
        }
        if (editedHost.kind === 'ssh' && !editedHost.password && !editedHost.credential) {
          setError('请填写 SSH 密码。')
          return
        }
        if (editedHost.kind === 'jumpserver' && (!editedHost.infra || !editedHost.asset || !editedHost.account)) {
          setError('请选择堡垒机实例并填写资产和系统账号。')
          return
        }
        if (editedHost.kind === 'ssh' && editedHost.os === 'windows') {
          const startScript = String(editedProfile.startCmd || '').trim().replace(/^"(.*)"$/, '$1')
          if (startScript && !/\.(ps1|bat|cmd)$/i.test(startScript)) {
            setError('Windows 启动命令请填写 .ps1 / .bat / .cmd 脚本路径（可相对远端目录）。')
            return
          }
        }
        setBusy(true)
        try {
          let hostId = editedHost.id
          const shared = hostId && state.profiles.some(item => item.id !== editedProfile.id && item.hostId === hostId)
          if (!hostId || shared) hostId = `h-${Date.now().toString(36)}`
          const savedHost = { ...editedHost, id: hostId, name: editedHost.name.trim() || editedProfile.name.trim() }
          if (draft.isNew) savedHost.authorized = false
          const hosts = state.hosts.some(item => item.id === hostId)
            ? state.hosts.map(item => item.id === hostId ? savedHost : item)
            : [...state.hosts, savedHost]
          const savedProfile = { ...editedProfile, name: editedProfile.name.trim(), hostId, build: editedProfile.build ?? [], envVars: editedProfile.envVars ?? {} }
          const profiles = state.profiles.some(item => item.id === savedProfile.id)
            ? state.profiles.map(item => item.id === savedProfile.id ? savedProfile : item)
            : [...state.profiles, savedProfile]
          const saved = await api('/deploy/state', {
            method: 'PUT',
            body: JSON.stringify({ hosts, profiles, runs: state.runs }),
          })
          setState(saved)
          setWorkspaceId(savedProfile.workspaceId)
          setSelectedId(savedProfile.id)
          setDraft(null)
          setDraftChanged(false)
          setError('')
        } catch (cause) {
          setError(String(cause.message || cause))
        } finally {
          setBusy(false)
        }
      }

      async function deleteProfile(item) {
        if (!window.confirm(`确定删除配置“${item.name}”吗？只删除此配置及其运行历史，不删除主机记录。`)) return
        try {
          const saved = await api(`/deploy/profiles/${encodeURIComponent(item.id)}`, { method: 'DELETE' })
          setState(saved)
          setSelectedId(saved.profiles.find(value => value.workspaceId === workspaceId)?.id ?? null)
          setError('')
        } catch (cause) {
          setError(String(cause.message || cause))
        }
      }

      async function probeHost(hostId) {
        setCheckingHost(hostId)
        try {
          const result = await api('/deploy/hosts/probe', { method: 'POST', body: JSON.stringify({ hostId }) })
          setHostChecks(current => ({ ...current, [hostId]: result }))
        } catch (cause) {
          setHostChecks(current => ({ ...current, [hostId]: { ok: false, checkedAt: new Date().toISOString(), error: String(cause.message || cause) } }))
        } finally {
          setCheckingHost(null)
        }
      }

      async function startRun(confirm) {
        if (!profile) return
        setBusy(true)
        try {
          await api('/deploy/run', {
            method: 'POST',
            body: JSON.stringify({ profileId: profile.id, dryRun, confirm }),
          })
          setError('')
          setConfirming(null)
          setConfirmText('')
          setTimeout(refresh, 600)
        } catch (cause) {
          setError(String(cause.message || cause))
        } finally {
          setBusy(false)
        }
      }

      function onDeploy() {
        if (!profile) return
        if (profile.env === 'prod') {
          setConfirming(profile)
          return
        }
        startRun(undefined)
      }

      async function authorize(hostId, on) {
        try {
          setState(await api('/deploy/authorized', { method: 'POST', body: JSON.stringify({ hostId, authorized: on }) }))
          setError('')
        } catch (cause) {
          setError(String(cause.message || cause))
        }
      }

      async function rollback() {
        if (!profile) return
        setBusy(true)
        try {
          await api('/deploy/rollback', { method: 'POST', body: JSON.stringify({ profileId: profile.id }) })
          setError('')
          setTimeout(refresh, 600)
        } catch (cause) {
          setError(String(cause.message || cause))
        } finally {
          setBusy(false)
        }
      }

      const blocked = Boolean(draft || !profile || !authorized || !preflight || preflight.ok === false)

      return h('div', { style: S.app },
        h('div', { style: S.top },
          h('strong', null, '一键部署'),
          h('label', { style: { fontSize: 11, opacity: 0.7 } }, '工作区'),
          h('select', { style: { ...S.input, width: 250 }, value: workspaceId ?? '', onChange: event => { setWorkspaceId(event.target.value); setSelectedId(null); setDraft(null) } },
            workspaceOptions.length ? workspaceOptions.map(item => h('option', { key: item.id, value: item.id }, item.title)) : h('option', { value: '', disabled: true }, 'DSH 暂无工作区')),
          h('select', { style: { ...S.input, width: 220 }, value: selectedId || '', onChange: event => setSelectedId(event.target.value), disabled: workspaceProfiles.length === 0 },
            workspaceProfiles.length ? workspaceProfiles.map(item => h('option', { key: item.id, value: item.id }, `${item.name} · ${item.env === 'prod' ? '生产' : '测试'}`)) : h('option', { value: '' }, '暂无部署配置')),
          h('span', { style: S.chip }, host ? `${host.kind === 'ssh' ? 'SSH 直连' : 'JumpServer'}${hostSystemLabel(host)} · ${host.name}` : '未选择配置'),
          preflight ? h('span', {
            style: { ...S.chip, background: preflight.ok ? 'rgba(15,157,88,.15)' : 'rgba(198,40,40,.15)' },
          }, preflight.ok ? '预检通过' : '预检未通过') : null,
          h('div', { style: { flex: 1 } }),
          error ? h('span', { style: { color: '#c62828', fontSize: 11.5, maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis' }, title: error }, error) : null,
          h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, opacity: 0.8 } },
            h('input', { type: 'checkbox', checked: dryRun, onChange: event => setDryRun(event.target.checked) }),
            'dry-run'),
          h('button', { style: S.btn, onClick: rollback, disabled: busy || !authorized || !profile }, '回滚'),
          h('button', { style: S.primary, onClick: onDeploy, disabled: busy || blocked },
            profile && profile.env === 'prod' ? '部署到生产' : '一键部署')),

        h('div', { style: S.body },
          h('div', { style: { display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'auto' } },
            h(ConfigList, {
              profiles: workspaceProfiles,
              selectedId,
              onSelect: setSelectedId,
              onNew: workspaceId ? () => makeDraft() : null,
              onEdit: makeDraft,
              onDelete: deleteProfile,
            }),
            h(HostList, {
              hosts: monitorHosts,
              checks: hostChecks,
              checking: checkingHost,
              onProbe: probeHost,
            })),

          draft
            ? h(ConfigEditor, { draft, workspaces, infra: state?.infra ?? [], onChange: value => { setDraft(value); setDraftChanged(true) }, onSave: saveDraft, onCancel: cancelDraft, busy, error })
            : h(ConfigSummary, { profile, host, authorized, onEdit: () => profile && makeDraft(profile), onAuthorize: authorize }),

          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12, minHeight: 0 } },
            h(Preflight, { preflight }),
            h(RunPanel, { running, lastRun, log }),
            h(RunHistory, { runs: profileRuns, expandedId: expandedRun, onToggle: id => setExpandedRun(expandedRun === id ? null : id) }))),

        confirming
          ? h(ProdConfirm, {
            profile: confirming,
            host: state.hosts.find(item => item.id === confirming.hostId) ?? null,
            confirmText,
            busy,
            onText: setConfirmText,
            onCancel: () => { setConfirming(null); setConfirmText('') },
            onConfirm: () => startRun('prod'),
          })
          : null)
    }

    function PanelIcon() {
      // The panellist row draws the label itself; the component supplies the glyph.
      return h('span', { style: { display: 'inline-flex', alignItems: 'center' }, title: '一键部署' },
        h('span', { 'aria-hidden': true, style: { fontSize: 14 } }, '⇪'))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const slots = ctx.get('slots')
        const disposers = []
        disposers.push(slots.inject('main', () => slots.register({ name: 'main', key: PANEL_ID }, DeployPage)))
        disposers.push(slots.inject('sidebar.panellist', () => slots.register({
          name: 'sidebar.panellist', id: PANEL_ID, order: PANEL_ORDER, label: () => '一键部署',
        }, PanelIcon)))
        return () => { for (const dispose of disposers) { try { dispose() } catch {} } }
      },
    }
  },
})
