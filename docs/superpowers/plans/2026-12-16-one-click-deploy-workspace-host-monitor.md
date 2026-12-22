# 一键部署工作区与主机监控 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将部署页改为工作区优先、配置显式增删保存，并提供 SSH/JumpServer 主机通信监控。

**Architecture:** 继续由 `/deploy` 后端 API 管理单一页面配置文档，后端从可选 `workspaceRegistry` 读取 DSH 工作区并执行只读通道探测。客户端保留现有三栏布局，增加工作区/配置上下文筛选和页面内配置编辑模式；配置的连接种类继续由 host/profile 既有模型表达。

**Tech Stack:** Node.js ES modules, ssh2, DSH Cordis Host/Client plugin API, plain JavaScript React runtime, node:test.

**Spec:** `docs/superpowers/specs/2026-12-16-one-click-deploy-workspace-host-monitor-design.md`

## Global Constraints

- 插件显示名为「一键部署」，内部 ID、工具名与 `/deploy` API 前缀保持兼容。
- 通信探测不得自动授权、信任 SSH 指纹或执行部署命令。
- 旧配置、主机和运行历史保留；不存在工作区关联的旧配置进入未关联分组。
- 删除仅删除所选 profile；当前运行中的 profile 禁止删除；不级联删除 host 或历史。
- 空配置状态不得注入 demo 配置。

## Review Focus

- `workspaceRegistry` 不可用：state API 返回空 workspace 集合，客户端仍能呈现旧 profile 的未关联项和空状态。
- 旧 profile 无 workspaceId：通过 `projectRoot` 与 workspace.path 匹配，未匹配项不可静默丢弃。
- SSH 主机未知/变化指纹：通信探测失败并维持 known-hosts 与授权状态不变。
- JumpServer 会话过期或资产/账号不可用：状态显示不可通信及原因，不将探测失败归为可达。
- 删除运行中 profile 或并发删除不存在 profile：服务器拒绝/幂等处理，不损坏其余配置和历史。

---

### Task 1: 页面 API 和工作区关联数据

**Files:**
- Modify: `lib/routes.js`
- Modify: `lib/page-store.js`
- Test: `test/deploy.test.js`

**Interfaces:**
- `stateView(workspaceRegistry?)` 输出 `{workspaces:[{id,title,path}], hosts, profiles, runs, infra, configPath}`。
- 新增 `POST /deploy/hosts/probe`，接受 `{hostId}`，返回 `{hostId, checkedAt, ok, kind, checks, error?}`。
- 新增 `DELETE /deploy/profiles/:profileId`，移除 profile 并仅移除该 profile 的运行历史；若 activeRuns 中存在同 profile 的运行则返回 409。
- `profile.workspaceId` 为可选向后兼容字段；profile.projectRoot 仍是部署引擎工作目录。

- [ ] 写路由回归用例：workspace registry 投影；SSH 与 JumpServer probe 调用结果且无已知主机/授权状态写入；删除 profile 时保留 hosts、过滤其历史，运行中返回 409。
- [ ] 用 `node --test --test-isolation=none test/deploy.test.js` 确认新增断言在实现前失败。
- [ ] 从 `ctx.get('workspaceRegistry')` 可选取得 registry 并传入 state view；缺失时返回空数组。
- [ ] 复用 `toEngineProfile` 和 `createInfraRuntime().probe()` 实现 host probe；当 SSH 的 `acceptNewHost` 未显式允许时仍只读探测，不持久化 known_hosts。
- [ ] 实现带运行锁检查的 profile 删除路由；历史记录中删除对应 profileId 的项，主机不级联删除。
- [ ] 重跑路由定向用例确认通过。

### Task 2: 插件名称与页面状态/配置编辑

**Files:**
- Modify: `cordis.patch.yml`
- Modify: `client.js`
- Test: `test/deploy.test.js`（无额外 UI 测试 harness 时用静态 bundle/DOM 验证）

**Interfaces:**
- Client `DeployPage` 从 `/deploy/state` 读取 workspaces 并维护 `workspaceId`、`selectedId`、`editingProfile`。
- 新建/编辑在独立页面内视图呈现；保存通过现有 `PUT /deploy/state`；取消返回且未保存草稿不写入。
- `workspaceId` 以 id 存储；legacy profile 用标准化绝对路径匹配 workspace.path，未匹配者属于 `未关联工作区`。

- [ ] 增加配置保存/校验回归断言，确保 workspaceId 可持久化且无 workspaceId 的旧配置仍可通过校验。
- [ ] 改入口显示名为「一键部署」，保留 bundle id。
- [ ] 将顶部首项改为 workspace picker；切换后按 workspaceId/匹配 projectRoot 筛 profile 与 runs。
- [ ] 实现空 workspace、未关联 profile 和空 profile 状态，不注入任何 demo 数据。
- [ ] 实现新增/编辑视图，字段包括工作区、名称、SSH/JumpServer、其各自连接字段、构建工作目录、构建/产物/发布/验证；新建默认 `projectRoot=workspace.path`、workspaceId=workspace.id。
- [ ] 保存按钮验证必填项并显式提交；保存成功返回主界并选择该 profile；取消对未保存表单询问丢弃。
- [ ] 配置项提供编辑和删除，删除前确认；只有删除成功后更新状态。

### Task 3: 主机状态监控及操作上下文

**Files:**
- Modify: `client.js`
- Modify: `docs/STATUS.md`

**Interfaces:**
- 主机监控对每个当前工作区关联 host 显示 `未检测 | 检测中 | 可通信 | 不可通信`、最近时间与简短原因。
- 检测按钮调用 `POST /deploy/hosts/probe`。

- [ ] 实现状态监控列表和单主机探测状态机；请求中禁止重复检测。
- [ ] 将授权状态提示放在部署操作附近；保留部署/回滚门禁，但移除主机行上的授权/取消授权主按钮。
- [ ] 页面标题/侧栏统一显示「一键部署」，工作区、配置、环境摘要无歧义。
- [ ] 更新 STATUS 说明已实现界面功能及验证边界。

### Task 4: 验证与交付

**Files:**
- Inspect/modify only when needed: `client.js`, `lib/routes.js`, `lib/page-store.js`

- [ ] 执行全部 `npm test` 并记录结果。
- [ ] 执行 `node --check client.js` 与 `node --check lib/routes.js`、`node --check lib/page-store.js`。
- [ ] 使用 ego-browser 在当前 DSH Web 页面确认工作区选择、新建表单、保存/删除对话、主机检测状态与旧配置兼容空态；若插件热构建 watcher 未运行，说明需刷新/重启生效。
- [ ] 检查 diff 和截图/运行证据后汇报改动、验证与风险。
