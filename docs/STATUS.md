# dsh-deploy 交付状态

> 最后更新：2026-12-16。本文件是交接说明：已实现什么、验证到什么程度、哪些没验证、恢复工作前按什么顺序做。

## 一句话

插件已能完成「构建 → 产物哈希 → 上传 → 备份 → 重启 → 新 PID 验证 → 回滚」的完整链路，并通过 **JumpServer（连接令牌）** 与 **SSH 直连** 两种通道访问目标机；管理页面（侧栏入口 + 主面板）的**代码与渲染已自证**，只差一次宿主重启上线。

## 交付物

| 文件 | 作用 |
|---|---|
| `lib/index.js` | Cordis 入口：注册 4 个工具 + `/deploy` 路由 + 凭据读取器 |
| `lib/tools.js` | `deploy_targets / deploy_plan / deploy_run / deploy_status` |
| `lib/engine.js` | 串行流水线、产物/清单、备份、原子替换、新 PID 验证、回滚 |
| `lib/transport.js` | ssh2 通道（密码/私钥/Agent、SFTP、分片、进度）与 JumpServer 令牌通道 |
| `lib/jumpserver-api.js` | v1 REST、会话 Cookie、CSRF、连接令牌、资产/账号探测 |
| `lib/credentials.js` | 凭据缝（`ctx.get('credentials')` → `DSH_DEPLOY_*` 引用），文件库兜底 |
| `lib/known-hosts.js` | 主机指纹 TOFU（未知拒绝 / 变更硬失败） |
| `lib/preflight.js` | 部署前检查（会话、资产、账号、协议、指纹） |
| `lib/page-store.js` | 页面自有配置 `~/.dsh/deploy/page.json`、校验、授权、运行摘要 |
| `lib/routes.js` | 页面 API：state / run / rollback / authorized / hosts.forget / preflight |
| `client.js` | 页面：配置、表单、预检、授权、指数、历史、一键部署、回滚 |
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
| 页面（配置、预检、历史、一键部署、回滚） | ✅ | ✅ 桩宿主渲染 + DOM 断言；❌ 真实宿主未上线 |
| 凭据缝（DSH credentials） | ✅ | ✅ 单测（服务优先 + 文件兜底） |

**测试：30 通过**（`npm test`）。

## 未完成的三项与解除条件

| # | 事项 | 解除条件 |
|---|---|---|
| 1 | `/deploy` 路由与侧栏入口上线 | **重启一次 DSH**。插件 fiber 现为 `failed`（历史原因：早期 `ctx.webServer` 未声明注入，已修但热重载不重试）。`remove_bundle` 报 `bundle-in-use`、`set_plugin` 报 `overridden`，只有重启能重新 `apply` |
| 2 | JumpServer 真机端到端 | 一份有效会话 Cookie：在 `~/.dsh/deploy/credentials.json` 写 `"deploy/jms-oa-session": "jms_sessionid=…; jms_csrftoken=…"`，或经凭据服务 `set('DSH_DEPLOY_DEPLOY_JMS_OA_SESSION', …)` |
| 3 | 真实发布 / 回滚 | 明确「可以重启测试环境应用」。当前只做 dry-run 与传输层探针，未覆盖目标机上的 jar 与服务 |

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
