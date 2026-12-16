/**
 * Browser half of dsh-deploy: a deployment page in the main panel, reachable
 * from the sidebar row that sits after the task board.
 *
 * Plain JavaScript on purpose — it uses the React instance from the browser
 * module table, so no bundler is needed and the page can be iterated without a
 * build step.
 */
window.__ModuleLoader__.load({
  id: 'dsh-deploy',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const PANEL_ID = 'dsh-deploy'
    const PANEL_ORDER = 60

    const S = {
      app: { display: 'grid', gridTemplateRows: 'auto 1fr', height: '100%', minHeight: 0, font: '13px/1.5 system-ui, sans-serif' },
      top: { display: 'flex', alignItems: 'center', gap: 10, padding: '10px 16px', borderBottom: '1px solid var(--dsh-border, #e4e8ee)' },
      body: { display: 'grid', gridTemplateColumns: '220px minmax(0,1fr) 340px', gap: 12, padding: 12, minHeight: 0, overflow: 'hidden' },
      card: { border: '1px solid var(--dsh-border, #e4e8ee)', borderRadius: 10, background: 'var(--dsh-panel, #fff)', minHeight: 0, display: 'flex', flexDirection: 'column' },
      head: { padding: '9px 12px', borderBottom: '1px solid var(--dsh-border, #e4e8ee)', fontWeight: 600, fontSize: 12 },
      row: { display: 'flex', alignItems: 'center', gap: 8, padding: '6px 12px', cursor: 'pointer' },
      lbl: { fontSize: 11.5, color: 'var(--dsh-muted, #697386)', display: 'block', marginBottom: 3 },
      input: { height: 28, width: '100%', border: '1px solid var(--dsh-border, #d3d9e2)', borderRadius: 6, padding: '0 8px', font: 'inherit', background: 'transparent', color: 'inherit' },
      btn: { height: 28, padding: '0 12px', borderRadius: 6, border: '1px solid var(--dsh-border, #d3d9e2)', background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit' },
      primary: { height: 28, padding: '0 14px', borderRadius: 6, border: '1px solid #2563eb', background: '#2563eb', color: '#fff', cursor: 'pointer', font: 'inherit', fontWeight: 600 },
      log: { margin: 0, padding: 10, overflow: 'auto', background: '#0f1520', color: '#c8d3e4', font: '11.5px/1.6 ui-monospace, Consolas, monospace', whiteSpace: 'pre-wrap', flex: 1, borderRadius: '0 0 10px 10px' },
    }

    function field(label, value, onChange, placeholder) {
      return h('div', { style: { marginBottom: 8 } },
        h('label', { style: S.lbl }, label),
        h('input', { style: S.input, value: value ?? '', placeholder, onChange: e => onChange(e.target.value) }))
    }

    /** "JAVA_HOME=C:\\jdk17, LANG=C" -> { JAVA_HOME: 'C:\\jdk17', LANG: 'C' } */
    function parseEnv(text) {
      const out = {}
      for (const part of String(text || '').split(',')) {
        const trimmed = part.trim()
        if (trimmed.length === 0) continue
        const index = trimmed.indexOf('=')
        if (index <= 0) continue
        out[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim()
      }
      return out
    }

    function formatEnv(value) {
      return Object.entries(value || {}).map(([key, item]) => `${key}=${item}`).join(', ')
    }

    async function api(path, options) {
      const res = await fetch(path, { credentials: 'same-origin', headers: { 'content-type': 'application/json' }, ...options })
      const text = await res.text()
      const json = text ? JSON.parse(text) : null
      if (!res.ok) throw new Error((json && (json.error || (json.problems || []).join('; '))) || res.statusText)
      return json
    }

    function DeployPage() {
      const [state, setState] = React.useState(null)
      const [selectedId, setSelectedId] = React.useState(null)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [preflight, setPreflight] = React.useState(null)
      const [expandedRun, setExpandedRun] = React.useState(null)

      const refresh = React.useCallback(async () => {
        try {
          const next = await api('/deploy/state')
          setState(next)
          setSelectedId(current => current ?? (next.profiles[0] && next.profiles[0].id) ?? null)
          setError('')
        } catch (e) {
          setError(String(e.message || e))
        }
      }, [])

      React.useEffect(() => { refresh(); const timer = setInterval(refresh, 4000); return () => clearInterval(timer) }, [refresh])

      // Preflight runs on selection: a broken session or an unauthorized
      // account must block the button, not surface halfway through an upload.
      React.useEffect(() => {
        if (!selectedId) { setPreflight(null); return }
        let alive = true
        api(`/deploy/preflight?profileId=${encodeURIComponent(selectedId)}`)
          .then(result => { if (alive) setPreflight(result) })
          .catch(e => { if (alive) setPreflight({ ok: false, checks: [{ name: '预检', status: 'fail', detail: String(e.message || e) }] }) })
        return () => { alive = false }
      }, [selectedId])

      const profile = state && state.profiles.find(item => item.id === selectedId)
      const host = state && profile ? state.hosts.find(item => item.id === profile.hostId) : null
      const authorized = Boolean(host && host.authorized)

      function patchProfile(patch) {
        if (!state || !profile) return
        const next = { ...state, profiles: state.profiles.map(item => (item.id === profile.id ? { ...item, ...patch } : item)) }
        setState(next)
      }

      async function save() {
        if (!state) return
        setBusy(true)
        try {
          const saved = await api('/deploy/state', { method: 'PUT', body: JSON.stringify({ hosts: state.hosts, profiles: state.profiles, runs: state.runs }) })
          setState(saved)
          setError('')
        } catch (e) {
          setError(String(e.message || e))
        } finally {
          setBusy(false)
        }
      }

      async function run() {
        if (!profile) return
        setBusy(true)
        try {
          await api('/deploy/run', { method: 'POST', body: JSON.stringify({ profileId: profile.id, dryRun: false }) })
          setError('')
          setTimeout(refresh, 600)
        } catch (e) {
          setError(String(e.message || e))
        } finally {
          setBusy(false)
        }
      }

      async function authorize(hostId, on) {
        try {
          setState(await api('/deploy/authorized', { method: 'POST', body: JSON.stringify({ hostId, authorized: on }) }))
          setError('')
        } catch (e) {
          setError(String(e.message || e))
        }
      }

      async function forget(hostId) {
        try {
          setState(await api('/deploy/hosts/forget', { method: 'POST', body: JSON.stringify({ hostId }) }))
          setError('')
        } catch (e) {
          setError(String(e.message || e))
        }
      }

      async function rollback() {
        if (!profile) return
        setBusy(true)
        try {
          await api('/deploy/rollback', { method: 'POST', body: JSON.stringify({ profileId: profile.id }) })
          setError('')
          setTimeout(refresh, 600)
        } catch (e) {
          setError(String(e.message || e))
        } finally {
          setBusy(false)
        }
      }

      const running = state && state.runs.find(run => run.running && run.profileId === selectedId)
      const lastLog = running && running.logTail ? running.logTail : (state && state.runs[0] && state.runs[0].logTail) || []

      return h('div', { style: S.app },
        h('div', { style: S.top },
          h('strong', null, '部署管理'),
          h('select', {
            style: { ...S.input, width: 190 }, value: selectedId ?? '',
            onChange: e => setSelectedId(e.target.value),
          }, (state ? state.profiles : []).map(item => h('option', { key: item.id, value: item.id }, `${item.name} · ${item.env === 'prod' ? '生产' : '测试'}`))),
          h('span', { style: { color: 'var(--dsh-muted,#697386)', fontSize: 11.5 } }, profile ? `${profile.remoteDir || ''}` : ''),
          h('div', { style: { flex: 1 } }),
          error ? h('span', { style: { color: '#c62828', fontSize: 11.5 } }, error) : null,
          h('button', { style: S.btn, onClick: save, disabled: busy }, '保存'),
          h('button', { style: S.btn, onClick: rollback, disabled: busy || !authorized }, '回滚'),
          h('button', { style: S.primary, onClick: run, disabled: busy || !profile || !authorized || (preflight ? !preflight.ok : false) }, profile && profile.env === 'prod' ? '部署到生产' : '一键部署')),

        h('div', { style: S.body },
          h('div', { style: S.card },
            h('div', { style: S.head }, `配置 ${state ? state.profiles.length : 0}`),
            h('div', { style: { overflow: 'auto' } },
              (state ? state.profiles : []).map(item => h('div', {
                key: item.id,
                style: { ...S.row, background: item.id === selectedId ? 'rgba(37,99,235,.08)' : 'transparent' },
                onClick: () => setSelectedId(item.id),
              }, h('span', { style: { flex: 1 } }, item.name), h('span', { style: { fontSize: 11, color: 'var(--dsh-muted,#697386)' } }, item.env === 'prod' ? '生产' : '测试'))))),

          h('div', { style: { ...S.card, padding: 12, overflow: 'auto' } },
            !profile ? h('div', { style: { color: 'var(--dsh-muted,#697386)' } }, '还没有配置。先在 ~/.dsh/deploy/page.json 写入 hosts 与 profiles，或通过 API PUT /deploy/state 创建。') : null,
            profile ? h('div', null,
              h('div', { style: S.head, marginBottom: 10, border: 0, padding: 0 }, '发布'),
              field('配置名称', profile.name, v => patchProfile({ name: v })),
              field('远端目录', profile.remoteDir, v => patchProfile({ remoteDir: v }), '/opt/app'),
              field('文件名', profile.fileName, v => patchProfile({ fileName: v }), 'app.jar'),
              field('启动脚本', profile.startCmd, v => patchProfile({ startCmd: v }), './start.sh'),
              field('进程关键字', profile.processKeyword, v => patchProfile({ processKeyword: v }), 'app.jar'),
              field('产物路径', profile.artifact, v => patchProfile({ artifact: v }), 'target/app.jar'),
              field('分片大小（MB）', profile.chunkSizeMB, v => patchProfile({ chunkSizeMB: Number(v) || 0 })),
              field('构建环境变量（K=V，逗号分隔）', formatEnv(profile.envVars), v => patchProfile({ envVars: parseEnv(v) }), 'JAVA_HOME=C:\\jdk-17'),
              h('div', { style: { marginTop: 6, padding: '8px 10px', border: '1px solid var(--dsh-border,#e4e8ee)', borderRadius: 8 } },
                h('div', { style: { fontSize: 12, marginBottom: 6 } },
                  `主机：${host ? host.name : '(未绑定)'} · 环境：${profile.env === 'prod' ? '生产' : '测试'}`),
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 11.5, color: 'var(--dsh-muted,#697386)' } },
                  h('span', null, host && host.kind === 'ssh' ? (host.trusted ? '指纹已确认' : '指纹待确认') : '堡垒机令牌'),
                  h('span', null, authorized ? '· 本会话已授权' : '· 本会话未授权'),
                  h('div', { style: { flex: 1 } }),
                  host && host.kind === 'ssh' && host.trusted
                    ? h('button', { style: S.btn, onClick: () => forget(host.id) }, '忘记指纹')
                    : null,
                  h('button', { style: S.btn, onClick: () => authorize(host.id, !authorized) },
                    authorized ? '取消授权' : '授权本会话部署'))),
              preflight ? h('div', { style: { marginTop: 8 } },
                h('div', { style: { fontSize: 11.5, color: 'var(--dsh-muted,#697386)', marginBottom: 4 } }, '预检'),
                (preflight.checks || []).map((check, index) => h('div', {
                  key: index, style: { display: 'flex', gap: 8, fontSize: 11.8, padding: '1px 0' },
                },
                h('span', { style: { width: 12, color: check.status === 'fail' ? '#c62828' : check.status === 'warn' ? '#b25e09' : '#0f9d58' } },
                  check.status === 'fail' ? '✕' : check.status === 'warn' ? '!' : '✓'),
                h('span', { style: { width: 84 } }, check.name),
                h('span', { style: { flex: 1, color: 'var(--dsh-muted,#697386)' } }, check.detail)))) : null) : null),

          h('div', { style: S.card },
            h('div', { style: S.head }, running ? `运行中 · ${running.id.slice(0, 8)}` : '最近运行'),
            h('div', { style: { padding: '8px 12px', overflow: 'auto', maxHeight: 180 } },
              (running && running.stages ? running.stages : ((state && state.runs[0] && state.runs[0].stages) || [])).map((stage, index) => h('div', {
                key: index, style: { display: 'flex', gap: 8, fontSize: 12, padding: '2px 0' },
              }, h('span', { style: { width: 14 } }, stage.status === 'ok' ? '✓' : stage.status === 'failed' ? '✕' : '·'), h('span', { style: { flex: 1 } }, stage.name), h('span', { style: { color: 'var(--dsh-muted,#697386)', fontSize: 11 } }, stage.status)))),
            h('pre', { style: { ...S.log, maxHeight: 200 } }, lastLog.join('\n') || '(暂无日志)'),
            h('div', { style: { borderTop: '1px solid var(--dsh-border,#e4e8ee)', maxHeight: 140, overflow: 'auto' } },
              (state ? state.runs.slice(0, 6) : []).map(item => h('div', { key: item.id },
                h('div', {
                  style: { ...S.row, fontSize: 11.8 },
                  onClick: () => setExpandedRun(expandedRun === item.id ? null : item.id),
                },
                h('span', { style: { width: 12 } }, item.ok === false ? '✕' : item.ok ? '✓' : '·'),
                h('span', { style: { flex: 1 } }, `${item.profileName || item.profileId}${item.kind === 'rollback' ? '（回滚）' : ''}`),
                h('span', { style: { color: 'var(--dsh-muted,#697386)' } }, item.summary && item.summary.durationSeconds ? `${item.summary.durationSeconds}s` : '')),
                expandedRun === item.id && item.summary
                  ? h('div', { style: { padding: '2px 12px 8px', fontSize: 11.3, color: 'var(--dsh-muted,#697386)' } },
                    item.summary.failedAt ? `失败于：${item.summary.failedAt}` : item.summary.ok ? '成功' : '未完成',
                    item.summary.artifact ? ` · ${item.summary.artifact.file} · ${String(item.summary.artifact.sha256).slice(0, 12)}…` : '',
                    item.summary.startedAt ? ` · ${item.summary.startedAt}` : '')
                  : null))))))
    }

    function PanelIcon() {
      // The panellist row draws the registered label itself; the component only
      // supplies the glyph, otherwise the row would read "部署 部署".
      return h('span', { style: { display: 'inline-flex', alignItems: 'center' }, title: '部署管理' },
        h('span', { 'aria-hidden': true, style: { fontSize: 14 } }, '⇪'))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const slots = ctx.get('slots')
        const disposers = []
        disposers.push(slots.inject('main', () => slots.register({ name: 'main', key: PANEL_ID }, DeployPage)))
        // The panellist owner turns each registered id into a row that selects
        // the `main` panel by that key; the component only supplies the row
        // content, so it must not switch panels while rendering.
        disposers.push(slots.inject('sidebar.panellist', () => slots.register({
          name: 'sidebar.panellist', id: PANEL_ID, order: PANEL_ORDER, label: () => '部署',
        }, PanelIcon)))
        return () => { for (const dispose of disposers) { try { dispose() } catch {} } }
      },
    }
  },
})
