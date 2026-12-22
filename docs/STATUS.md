# dsh-deploy 交付状态

> 最后更新：2026-12-22。新增 Windows 主机（SSH 直连 + Windows 启动脚本）支持；本机 Windows PowerShell 真实执行验证通过，真实远端 Windows OpenSSH 端到端仍待环境验证。

## 一句话

插件能完成「构建 → 产物哈希 → 上传 → 备份 → 重启 → 新 PID 验证 → 回滚」完整链路，并支持 **JumpServer（连接令牌）** 与 **SSH 直连（Linux / Windows OpenSSH）**。页面已实现工作区筛选、显式新增/编辑/保存、删除保护和主机只读通信检测；真实页面内操作尚未验证。

## 交付物

| 文件 | 作用 |
|---|---|
| `lib/index.js` | Cordis 入口：注册 4 个工具 + `/deploy` 路由 + 凭据读取器 |
| `lib/tools.js` | `deploy_targets / deploy_plan / deploy_run / deploy_status` |
| `lib/engine.js` | 串行流水线、产物/清单、备份、原子替换、新 PID 验证、回滚 |
| `lib/transport.js` | ssh2 通道（密码/私钥/Agent、SFTP、分片、进度）与 JumpServer 令牌通道 |
| `lib/jumpserver-api.js` | v1 REST、会话 Cookie、CSRF、连接令牌、资产/账号探测 |
| `lib/credentials.js` | 凭据缝（`ctx.get('credentials')` → DSH_DEPLOY_* 引用），文件库兜底 |
| SSH 页面凭据 | 配置页可直接输入密码；保存到本机 `credentials.json`，page.json 只保留自动生成的引用名；旧密码可留空沿用 |
| `lib/known-hosts.js` | 主机指纹 TOFU（未知拒绝 / 变更硬失败） |
| `lib/preflight.js` | 部署前检查（会话、资产、账号、协议、指纹） |
| `lib/page-store.js` | 页面自有配置、工作区兼容关联、校验、授权、运行摘要 |
| `lib/routes.js` | 页面 API：工作区 state、配置删除、主机通信探测、run / rollback / preflight |
| `client.js` | 一键部署页面：工作区筛选、配置编辑、主机状态监控、预检、历史、部署与回滚 |
| `docs/plan.md` | 方案与 M0 实测记录 |
| `docs/prototype/` | UI 原型与截图 |

## 能力矩阵

| 能力 | 实现 | 验证 |
|---|---|---|
| JumpServer：会话 + 连接令牌 + KoKo SSH | ✅ | ✅ 真机（0.87s 拿到 root shell） |
| JumpServer：资产/账号/SFTP 落点探测 | ✅ | ✅ 真机（sftp_home=/tmp、账号 deploy → deploy） |
| SSH 直连：密码 / 私钥 / 口令 / Agent | ✅ | 密码 ✅ 真机；私钥/Agent 仅单测 |
| 主机指纹 TOFU | ✅ | ✅ 真机记录；变更/未知分支单测 |
| 流式上传 + 进度回调 | ✅ | ✅ 真机（40B 探针）；307 MB 未上传验证 |
| 分片上传（大产物） | ✅ | ❌ 未真机验证 |
| 构建（含 envVars / 多步） | ✅ | ✅ 真机（demo-app 58s，307.8 MB） |
| 产物哈希 / 版本探测（git、svn） | ✅ | ✅ 真机（svn 850333、git sha） |
| 备份 `.bak.<ts>` / 原子替换 / 新 PID 验证 | ✅ | ✅ 单测（含失败即停） |
| 回滚到最新 `.bak` | ✅ | ✅ 单测（选择 + 新 PID） |
| 会话授权门禁 / 生产确认词 | ✅ | ✅ 单测 + 页面真实点击 |
| 工作区投影与旧 profile 路径匹配 | ✅ | ✅ 单测 |
| 主机只读 SSH/JumpServer 通信探测 API | ✅ | ✅ 路由单测；未对真实服务器探测 |
| 配置删除保护（运行中拒绝，主机保留） | ✅ | ✅ 路由单测 |
| 新页面真实 DSH Web 交互 | ✅ 代码 | ❌ 当前浏览器会话停在访问许可界面 |
| 页面（配置、预检、历史、一键部署、回滚） | ✅ | ✅ 桩宿主渲染 + DOM 断言；❌ 真实宿主未上线 |
| 凭据缝（DSH credentials） | ✅ | ✅ 单测（服务优先 + 文件兜底） |
| Windows 主机（SSH 直连，启动 .ps1/.bat/.cmd） | ✅ | ✅ 本机 PowerShell 5.1 真实执行命令 + 引擎全流程（本机文件传输替身）；❌ 真实远端 Windows OpenSSH 端到端 |
| Windows 分片上传 / 回滚 / 端口与 HTTP 探活 | ✅ | ✅ 命令级真实执行；❌ 真实远端 SFTP 分片 |

**测试：70 通过**（`npm test`）。

## 未完成的三项与解除条件

| # | 事项 | 解除条件 |
|---|---|---|
| 1 | `/deploy` 路由与侧栏入口上线 | **重启一次 DSH**。插件 fiber 现为 `failed`（历史原因：早期 `ctx.webServer` 未声明注入，已修但热重载不重试）。`remove_bundle` 报 `bundle-in-use`、`set_plugin` 报 `overridden`，只有重启能重新 `apply` |
| 2 | JumpServer 真机端到端 | 一份有效会话 Cookie：在 `~/.dsh/deploy/credentials.json` 写 `"deploy/jms-oa-session": "jms_sessionid=…; jms_csrftoken=…"`，或经凭据服务 `set('DSH_DEPLOY_DEPLOY_JMS_OA_SESSION', …)` |
| 3 | 真实发布 / 回滚 | 明确「可以重启测试环境应用」。当前只做 dry-run 与传输层探针，未覆盖目标机上的 jar 与服务 |
| 4 | 真实 Windows OpenSSH 端到端 | 一台启用 OpenSSH Server 的 Windows 测试机（SSH 密码/密钥凭据由用户在页面填写），并确认启动脚本会后台启动并返回 |

## 重启后的验收顺序

```bash
curl -s http://127.0.0.1:61196/deploy/state | head -c 200     # 期望 200 + JSON
```

1. 侧栏出现「部署」入口（排在任务看板后，`order: 60`），点开是部署管理页；
2. 选择 profile → 预检四项逐项显示；
3. 点「授权本会话部署」→ 主按钮解除置灰；
4. 首次 dry-run（只构建 + 哈希，不碰服务器）；
5. 真发布一次；失败用「回滚」还原最新 `.bak`；
6. 校验通过后，在 `docs/plan.md` 里把 M1 标记为完成。

## 已知风险

| 风险 | 说明 |
|---|---|
| **10.0.0.14 密码已出现在对话记录中** | 建议轮换；轮换后写入凭据库，不要在聊天里再发 |
| 322 MB × MFA 短会话 | 令牌 TTL 约 5 分钟，大包上传可能跨窗口；分片 + 断点续跑已实现但**未真机验证** |
| JumpServer 单文件上限 200 MB | 已知 `FILE_UPLOAD_SIZE_LIMIT_MB=200`；SFTP 通道是否受限**未验证**，分片就是为此准备 |
| 生产部署以 root 执行 | 授权账号是 `deploy → deploy`；建议生产改用受限系统用户 |
| 页面配置与项目配置是两套 | 页面写 `~/.dsh/deploy/page.json`，工具也读它；项目里的 `.dsh/deploy.json` 仍可用，但两者不互通（刻意设计，避免互相覆盖） |

## 恢复工作的命令

```bash
cd D:\AIGame\dsh-deploy
npm install
npm test
node --check client.js
```
