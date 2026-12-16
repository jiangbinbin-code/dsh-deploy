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

    async function api(path, options) {
      const res = await fetch(path, { credentials: 'same-origin', headers: { 'content-type': 'application/json' }, ...options })
      const text = await res.text()
      const json = text ? JSON.parse(text) : null
      if (!res.ok) throw new Error((json && (json.error || (json.problems || []).join('; '))) || res.statusText)
      return json
    }

    function Field({ label, value, onChange, placeholder }) {
      return h('div', { style: { marginBottom: 8 } },
        h('label', { style: S.lbl }, label),
        h('input', { style: S.input, value: value ?? '', placeholder, onChange: event => onChange(event.target.value) }))
    }

    function Picker({ label, value, options, onChange }) {
      return h('div', { style: { marginBottom: 8 } },
        h('label', { style: S.lbl }, label),
        h('select', { style: S.input, value: value ?? '', onChange: event => onChange(event.target.value) },
          options.map(option => h('option', { key: option.value, value: option.value }, option.label))))
    }

    // ------------------------------------------------------------- components

    function HostRow({ item, onAuthorize, onForget }) {
      const subtitle = item.kind === 'ssh' ? `${item.host}:${item.port ?? 22}` : `${item.asset}/${item.account}`
      const trust = item.kind === 'ssh' ? (item.trusted ? '指纹已确认' : '指纹待确认') : '令牌通道'
      return h('div', { style: { padding: '6px 8px', borderRadius: 6 } },
        h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 12.5 } },
          h('span', { style: { flex: 1 } }, item.name),
          h('span', { style: S.chip }, item.kind === 'ssh' ? 'SSH' : 'JMS')),
        h('div', { style: { fontSize: 11, opacity: 0.65 } }, subtitle),
        h('div', { style: { display: 'flex', gap: 6, marginTop: 3, fontSize: 11, alignItems: 'center' } },
          h('span', { style: { opacity: 0.7 } }, trust),
          h('div', { style: { flex: 1 } }),
          h('button', { style: S.btnSmall, onClick: () => onAuthorize(item.id, !item.authorized) },
            item.authorized ? '取消授权' : '授权'),
          item.kind === 'ssh' && item.trusted
            ? h('button', { style: S.btnSmall, onClick: () => onForget(item.id) }, '忘记指纹')
            : null))
    }

    function ConfigList({ profiles, selectedId, onSelect, onNew }) {
      return h('div', { style: S.card },
        h('div', { style: S.cardHead }, `部署配置 ${profiles.length}`),
        h('div', { style: { overflow: 'auto', padding: 6 } },
          profiles.map(profile => h('div', {
            key: profile.id,
            style: { ...S.row, background: profile.id === selectedId ? 'rgba(37,99,235,.10)' : 'transparent' },
            onClick: () => onSelect(profile.id),
          },
          h('span', { style: { flex: 1 } }, profile.name),
          h('span', { style: { ...S.chip, background: profile.env === 'prod' ? 'rgba(198,40,40,.15)' : 'rgba(127,127,127,.12)' } },
            profile.env === 'prod' ? '生产' : '测试')))),
        h('div', { style: { padding: 6, borderTop: `1px solid ${C.border}` } },
          h('button', { style: { ...S.btn, width: '100%' }, onClick: onNew }, '＋ 新建配置')))
    }

    function HostList({ hosts, onAuthorize, onForget }) {
      return h('div', { style: { ...S.card, marginTop: 12 } },
        h('div', { style: S.cardHead }, `主机与授权 ${hosts.length}`),
        h('div', { style: { overflow: 'auto', padding: 6 } },
          hosts.map(item => h(HostRow, { key: item.id, item, onAuthorize, onForget }))))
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

    function SectionBuild({ profile, onPatch, onBuildChange, onBuildAdd, onBuildRemove }) {
      return h('div', { style: S.section },
        h('div', { style: S.sectionTitle }, h('span', { style: S.idx }, '1'), '构建与产物'),
        h('div', { style: S.hint }, '命令按顺序执行；产物必须唯一命中，命中多个会拒绝部署。'),
        h('div', { style: S.lbl }, '构建命令序列'),
        profile.build.map((step, index) => h('div', { key: index, style: S.cmd },
          h('span', { style: { opacity: 0.5, fontSize: 11 } }, String(index + 1)),
          h('input', {
            style: S.input,
            value: step.run ?? '',
            placeholder: 'mvn clean package -DskipTests',
            onChange: event => onBuildChange(index, event.target.value),
          }),
          h('button', { style: { ...S.btnSmall, border: 0 }, onClick: () => onBuildRemove(index) }, '×'))),
        h('div', { style: { marginBottom: 10 } },
          h('button', { style: S.btn, onClick: onBuildAdd }, '＋ 添加命令')),
        h('div', { style: S.grid2 },
          h(Field, { label: '产物路径（唯一）', value: profile.artifact, onChange: value => onPatch({ artifact: value }), placeholder: 'target/app.jar' }),
          h(Field, { label: '构建工作目录', value: profile.projectRoot, onChange: value => onPatch({ projectRoot: value }), placeholder: 'D:\\work\\app' })),
        h(Field, {
          label: '构建环境变量（K=V，逗号分隔）',
          value: formatEnv(profile.envVars),
          onChange: value => onPatch({ envVars: parseEnv(value) }),
          placeholder: 'JAVA_HOME=C:\\jdk-17',
        }))
    }

    function SectionTransport({ profile, hosts, host, authorized, onPatch }) {
      const detail = !host
        ? '未绑定主机'
        : host.kind === 'ssh'
          ? `SSH ${host.username || ''}@${host.host}:${host.port ?? 22}`
          : `资产 ${host.asset} · 账号 ${host.account}`
      return h('div', { style: S.section },
        h('div', { style: S.sectionTitle }, h('span', { style: S.idx }, '2'), '通道'),
        h('div', { style: S.hint }, 'JumpServer 走一次性连接令牌，不保存目标机密码；SSH 直连无需堡垒机。'),
        h(Picker, {
          label: '主机',
          value: profile.hostId,
          options: hosts.map(item => ({ value: item.id, label: `${item.name}（${item.kind === 'ssh' ? 'SSH' : 'JumpServer'}）` })),
          onChange: value => onPatch({ hostId: value }),
        }),
        h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
          h('span', { style: S.chip }, detail),
          host && host.kind === 'ssh'
            ? h('span', { style: S.chip }, host.trusted ? `指纹 ${String(host.fingerprint || '').slice(0, 18)}…` : '指纹待确认')
            : null,
          h('span', { style: { ...S.chip, background: authorized ? 'rgba(15,157,88,.15)' : 'rgba(198,40,40,.15)' } },
            authorized ? '本会话已授权' : '本会话未授权')))
    }

    function SectionRelease({ profile, onPatch }) {
      return h('div', { style: S.section },
        h('div', { style: S.sectionTitle }, h('span', { style: S.idx }, '3'), '发布'),
        h('div', { style: S.hint }, '覆盖前自动保留 .bak.<时间戳>；上传先落临时文件再原子替换。'),
        h('div', { style: S.grid3 },
          h(Field, { label: '远端目录', value: profile.remoteDir, onChange: value => onPatch({ remoteDir: value }), placeholder: '/opt/app' }),
          h(Field, { label: '文件名', value: profile.fileName, onChange: value => onPatch({ fileName: value }), placeholder: 'app.jar' }),
          h(Field, { label: '分片大小（MB）', value: profile.chunkSizeMB, onChange: value => onPatch({ chunkSizeMB: Number(value) || 0 }) })),
        h('div', { style: S.grid2 },
          h(Field, { label: '启动脚本', value: profile.startCmd, onChange: value => onPatch({ startCmd: value }), placeholder: './start.sh' }),
          h(Field, { label: '进程关键字', value: profile.processKeyword, onChange: value => onPatch({ processKeyword: value }), placeholder: 'app.jar' })))
    }

    function SectionVerify({ profile, onPatch }) {
      const verify = profile.verify || { kind: 'process' }
      return h('div', { style: S.section },
        h('div', { style: S.sectionTitle }, h('span', { style: S.idx }, '4'), '验证'),
        h('div', { style: S.hint }, '重启后必须出现「不在旧 PID 集合里」的新进程，否则判定失败。'),
        h('div', { style: S.grid3 },
          h(Picker, {
            label: '方式',
            value: verify.kind || 'process',
            options: [
              { value: 'process', label: '进程存活（新 PID）' },
              { value: 'port', label: '端口探活' },
              { value: 'http', label: 'HTTP 探活' },
            ],
            onChange: value => onPatch({ verify: { ...verify, kind: value } }),
          }),
          h(Field, { label: '轮询超时（秒）', value: profile.pollTimeout, onChange: value => onPatch({ pollTimeout: Number(value) || 0 }) }),
          h(Field, {
            label: verify.kind === 'http' ? 'HTTP 地址' : '端口',
            value: verify.kind === 'http' ? (verify.url || '') : (verify.port || ''),
            onChange: value => onPatch({ verify: verify.kind === 'http' ? { ...verify, url: value } : { ...verify, port: Number(value) || 0 } }),
            placeholder: verify.kind === 'http' ? 'http://127.0.0.1:8080/health' : '8080',
          })))
    }

    function SectionSafety({ profile, onPatch }) {
      return h('div', { style: S.sectionLast },
        h('div', { style: S.sectionTitle }, h('span', { style: S.idx }, '5'), '安全'),
        h(Picker, {
          label: '环境',
          value: profile.env,
          options: [{ value: 'test', label: '测试' }, { value: 'prod', label: '生产（需确认词）' }],
          onChange: value => onPatch({ env: value }),
        }),
        h('div', { style: { fontSize: 11.5, opacity: 0.7 } },
          profile.env === 'prod'
            ? '生产部署会要求输入确认词，并保留 .bak 备份。'
            : '测试环境部署无需确认词，仍会保留 .bak 备份。'))
    }

    function ProdConfirm({ profile, confirmText, onText, onCancel, onConfirm, busy }) {
      return h('div', { style: S.modalWrap },
        h('div', { style: S.modal },
          h('h3', { style: S.modalTitle }, '部署到生产环境'),
          h('p', { style: S.modalText }, `将覆盖 ${profile.remoteDir}/${profile.fileName} 并重启服务，过程中会有短暂中断。`),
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
      const [preflight, setPreflight] = React.useState(null)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [dirty, setDirty] = React.useState(false)
      const [dryRun, setDryRun] = React.useState(false)
      const [expandedRun, setExpandedRun] = React.useState(null)
      const [confirming, setConfirming] = React.useState(null)
      const [confirmText, setConfirmText] = React.useState('')

      const refresh = React.useCallback(async () => {
        try {
          const next = await api('/deploy/state')
          setState(current => (dirty && current ? current : next))
          setSelectedId(id => id ?? (next.profiles[0] && next.profiles[0].id) ?? null)
          setError('')
        } catch (cause) {
          setError(String(cause.message || cause))
        }
      }, [dirty])

      React.useEffect(() => {
        refresh()
        const timer = setInterval(refresh, 4000)
        return () => clearInterval(timer)
      }, [refresh])

      React.useEffect(() => {
        if (!selectedId) {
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
      }, [selectedId])

      const profile = state && state.profiles.find(item => item.id === selectedId)
      const host = state && profile ? state.hosts.find(item => item.id === profile.hostId) : null
      const authorized = Boolean(host && host.authorized)
      const running = state && state.runs.find(run => run.running && run.profileId === selectedId)
      const lastRun = state && state.runs[0]
      const log = (running && running.logTail) || (lastRun && lastRun.logTail) || []

      function patchProfile(patch) {
        if (!state || !profile) return
        setDirty(true)
        setState({ ...state, profiles: state.profiles.map(item => (item.id === profile.id ? { ...item, ...patch } : item)) })
      }

      function newProfile() {
        if (!state) return
        const id = `p-${Date.now().toString(36)}`
        setDirty(true)
        setState({
          ...state,
          profiles: [...state.profiles, {
            id,
            name: '新配置',
            hostId: (state.hosts[0] && state.hosts[0].id) || '',
            env: 'test',
            projectRoot: '',
            build: [{ kind: 'command', run: 'mvn clean package -DskipTests' }],
            artifact: 'target/app.jar',
            remoteDir: '/opt/app',
            fileName: 'app.jar',
            startCmd: './start.sh',
            processKeyword: 'app.jar',
            chunkSizeMB: 100,
            pollTimeout: 300,
            verify: { kind: 'process' },
          }],
        })
        setSelectedId(id)
      }

      async function save() {
        if (!state) return
        setBusy(true)
        try {
          const saved = await api('/deploy/state', {
            method: 'PUT',
            body: JSON.stringify({ hosts: state.hosts, profiles: state.profiles, runs: state.runs }),
          })
          setState(saved)
          setDirty(false)
          setError('')
        } catch (cause) {
          setError(String(cause.message || cause))
        } finally {
          setBusy(false)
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

      async function forget(hostId) {
        try {
          setState(await api('/deploy/hosts/forget', { method: 'POST', body: JSON.stringify({ hostId }) }))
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

      React.useEffect(() => {
        if (!state) return undefined
        const timer = setTimeout(() => {
          if (dirty && state) save()
        }, 1200)
        return () => clearTimeout(timer)
      }, [state, dirty])

      const blocked = !profile || !authorized || !preflight || preflight.ok === false

      return h('div', { style: S.app },
        h('div', { style: S.top },
          h('strong', null, '部署管理'),
          h('select', {
            style: { ...S.input, width: 200 },
            value: selectedId || '',
            onChange: event => setSelectedId(event.target.value),
          }, (state ? state.profiles : []).map(item => h('option', { key: item.id, value: item.id },
            `${item.name} · ${item.env === 'prod' ? '生产' : '测试'}`))),
          h('div', { style: { display: 'inline-flex', border: `1px solid ${C.border}`, borderRadius: 6, overflow: 'hidden' } },
            ['test', 'prod'].map(env => h('button', {
              key: env,
              style: {
                border: 0,
                padding: '0 12px',
                height: 28,
                font: 'inherit',
                fontSize: 12,
                cursor: 'pointer',
                background: profile && profile.env === env ? 'rgba(37,99,235,.12)' : 'transparent',
                color: 'inherit',
                fontWeight: profile && profile.env === env ? 600 : 400,
              },
              onClick: () => patchProfile({ env }),
            }, env === 'prod' ? '生产' : '测试'))),
          h('span', { style: S.chip }, host ? `${host.kind === 'ssh' ? 'SSH' : 'JumpServer'} · ${host.name}` : '未绑定主机'),
          preflight ? h('span', {
            style: { ...S.chip, background: preflight.ok ? 'rgba(15,157,88,.15)' : 'rgba(198,40,40,.15)' },
          }, preflight.ok ? '预检通过' : '预检未通过') : null,
          h('div', { style: { flex: 1 } }),
          error ? h('span', { style: { color: '#c62828', fontSize: 11.5, maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis' }, title: error }, error) : null,
          h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, opacity: 0.8 } },
            h('input', { type: 'checkbox', checked: dryRun, onChange: event => setDryRun(event.target.checked) }),
            'dry-run'),
          h('button', { style: S.btn, onClick: save, disabled: busy || !dirty }, '保存'),
          h('button', { style: S.btn, onClick: rollback, disabled: busy || !authorized }, '回滚'),
          h('button', { style: S.primary, onClick: onDeploy, disabled: busy || blocked },
            profile && profile.env === 'prod' ? '部署到生产' : '一键部署')),

        h('div', { style: S.body },
          h('div', { style: { display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'auto' } },
            h(ConfigList, {
              profiles: state ? state.profiles : [],
              selectedId,
              onSelect: setSelectedId,
              onNew: newProfile,
            }),
            h(HostList, {
              hosts: state ? state.hosts : [],
              onAuthorize: authorize,
              onForget: forget,
            })),

          h('div', { style: { ...S.card, overflow: 'auto' } },
            !profile ? h('div', { style: { padding: 16, opacity: 0.7 } }, '还没有配置，点左侧「新建配置」开始。') : null,
            profile ? h('div', null,
              h(SectionBuild, {
                profile,
                onPatch: patchProfile,
                onBuildChange: (index, run) => patchProfile({
                  build: profile.build.map((step, at) => (at === index ? { ...step, run } : step)),
                }),
                onBuildAdd: () => patchProfile({ build: [...profile.build, { kind: 'command', run: '' }] }),
                onBuildRemove: index => patchProfile({ build: profile.build.filter((_, at) => at !== index) }),
              }),
              h(SectionTransport, { profile, hosts: state ? state.hosts : [], host, authorized, onPatch: patchProfile }),
              h(SectionRelease, { profile, onPatch: patchProfile }),
              h(SectionVerify, { profile, onPatch: patchProfile }),
              h(SectionSafety, { profile, onPatch: patchProfile })) : null),

          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12, minHeight: 0 } },
            h(Preflight, { preflight }),
            h(RunPanel, { running, lastRun, log }),
            h(RunHistory, { runs: state ? state.runs : [], expandedId: expandedRun, onToggle: id => setExpandedRun(expandedRun === id ? null : id) }))),

        confirming
          ? h(ProdConfirm, {
            profile: confirming,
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
      return h('span', { style: { display: 'inline-flex', alignItems: 'center' }, title: '部署管理' },
        h('span', { 'aria-hidden': true, style: { fontSize: 14 } }, '⇪'))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const slots = ctx.get('slots')
        const disposers = []
        disposers.push(slots.inject('main', () => slots.register({ name: 'main', key: PANEL_ID }, DeployPage)))
        disposers.push(slots.inject('sidebar.panellist', () => slots.register({
          name: 'sidebar.panellist', id: PANEL_ID, order: PANEL_ORDER, label: () => '部署',
        }, PanelIcon)))
        return () => { for (const dispose of disposers) { try { dispose() } catch {} } }
      },
    }
  },
})
