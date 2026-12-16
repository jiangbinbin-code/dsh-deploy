# dsh-deploy 方案 v3

> 状态：**方案草案，未实现**。
> 约束基线（2026-12-16 确认）：堡垒机为 **JumpServer，v3 / v4 并存**；**有 MFA 与无 MFA 的现场都要支持**；**访问密钥时有时无**；**没有内网制品库/对象存储**；面向**多项目通用**（每个项目不同）。

---

## 0. 结论先行

| # | 结论 | 理由 |
|---|---|---|
| 1 | **「JumpServer」不进核心模型** | 核心只认能力：认证 / 上传 / 执行 / 校验。JumpServer 是第一个实现，不是唯一实现 |
| 2 | **MFA 与访问密钥都不改变架构** | 认证做成 4 级阶梯：AK → 私有 Token → Web 会话(OTP) → 人工交接。有 AK 全自动，AK 被禁则一次 OTP + 会话复用，都不通则降级 |
| 3 | **没有制品库不引入新依赖** | 上传走 KoKo SFTP（资产目录模式可一次连接传多台），执行走作业中心；不通则退两跳，再不通退交接单 |
| 4 | **多项目的成本在配置，不在代码** | 两层配置（实例层 + 项目层）+ `deploy init` 按项目类型自动生成候选配方 |
| 5 | **以 Web UI 的能力为天花板** | Web 能做的（传文件、下发命令），会话认证都能做——因为调的是同一套 API。所以「AK 被禁」不等于「不能自动」 |

---

## 1. 目标与非目标

**目标**

- 对任意工作区：一条命令完成 构建 → 打包 → 上传 → 备份 → 替换 → 重启 → 校验，失败可回滚。
- 同一套插件服务多个项目：每个项目独立配置、独立历史、互不影响。
- 在「只能经 JumpServer 访问目标机」和「VPN 直连」两类现场都能用，且**自动选择当前现场可用的最优路径**。
- 把原来写在提示词里的部署规矩，变成**代码强制的不变量**（见 §7）。

**非目标（本版不做）**

- 不做 CI 编排（不替代 Jenkins/GitLab CI）。
- 不做制品库（无外部制品库，也不自建）。
- 不做 K8s 发布（`docker` 重启可做，滚动发布不做）。
- 不做生产库/数据库迁移。

---

## 2. 总体架构

```
┌─────────────────────────────────────────────────────────────┐
│  engine（产品无关，唯一执行者）                                │
│  probe → build → manifest → precheck → backup → upload →     │
│  activate → verify → record        （阶段可断点续跑）          │
└──────┬──────────────┬──────────────┬────────────────────────┘
       │              │              │
  AuthProvider   Transport      Executor          RecipeRegistry
  （谁在会话）    （怎么传字节）   （怎么执行命令）    （build/activate/verify）
       │              │              │
  ┌────┴────┐   ┌─────┴─────┐  ┌─────┴──────┐
  │ jms.ak  │   │ koko.sftp │  │ jobCenter  │
  │ jms.sess│   │ ssh.tunnel│  │ koko.shell │
  │ ssh.pwd │   │ ssh.sftp  │  │ ssh.shell  │
  │ manual  │   │ handoff   │  │ manual     │
  └─────────┘   └───────────┘  └────────────┘
```

- 引擎**不含任何产品分支**。`kind` 字符串决定加载哪个 provider；provider 自带 `options` 的 schema 校验。
- `probe()` 产出**能力报告**（能做 / 不能做 / 原因），引擎据此选路并写进运行记录与面板。
- 缺能力时**降级而不是失败**：缺「上传」→ 标记需人工摆渡；缺「执行」→ 产出交接单。
- 新适配器 = 1 个目录 + 1 行注册，引擎零改动。

---

## 3. 产品无关核心模型

```ts
Project      // 工作区（一个目录）
  Profile    // dev / test / prod / 自定义
    build     [{ kind, options }]          // 步骤序列：command | maven | gradle | npm | pnpm | dotnet | python
    artifact  { pick: glob[], checks{} }   // 产物收集 + 校验规则
    target    { infra, asset, account, paths{ remoteDir, fileName } }
    activate  { kind, options }            // systemd | nohup | pm2 | docker | supervisor | command
    verify    { kind, options }            // port | http | log | command | file
    confirm   { prod: boolean }            // prod 必须带当次确认参数
```

**Manifest（每次部署必生成）**：`git sha`、`build time`、产物文件清单 + 每个文件 `SHA256`、引擎版本、配方版本。远端落一份 `.dsh-deploy/manifest.json`，回滚以它为唯一依据。

---

## 4. 认证：能力阶梯

JumpServer 的二次认证发生在**登录**，访问密钥是**另一套凭据**，两者不互相替代。因此认证做成阶梯，逐级降：

| 级 | 方式 | 全自动 | 前提 | 失败信号 |
|---|---|---|---|---|
| **A1** | 访问密钥 + HMAC 请求签名 | ✅ | 用户已生成 AK 且未被禁用 | 401 / 403 / 提示密钥停用 |
| **A2** | 私有 Token（`Authorization: Token ...`） | ✅ | 管理员允许，且用户能拿到 | 同上 |
| **A3** | 密码 + OTP → Web 会话（Cookie + CSRF） | ⚠️ 每次建会话需一次 OTP | 账号有 MFA；OTP 由人输入 | 会话过期（默认策略由管理员定） |
| **A4** | 人工：插件产包 + 交接单 | — | 无 API 权限 | — |

**A3 的关键设计：会话复用 + 断点续跑**

- 一次 OTP 建立会话后，整轮部署（多台目标、多个阶段）复用它；不每台问一次。
- 会话过期（可能在部署中途）→ 记录已完成阶段 → 重新认证后**从断点继续**，不从头再来。
- OTP 只在内存通道输入，**不落盘、不进日志、不进运行记录**。
- 面板与终端双入口：面板弹输入框；无 GUI 时用 `waitingForHuman` 语义等待。

**A1 被禁用时怎么办**：不需要改代码。`probe()` 检测到 401/403 自动落到 A3；用户只看到「本次需要一次 OTP」。这就是「访问密钥时有时无」的唯一代价。

---

## 5. 传输与执行：无制品库的通道矩阵

能力和实际落点分离：**上传**与**执行**是两件独立可插拔的事。

| 路径 | 依赖 | 上传 | 执行 | 说明 |
|---|---|---|---|---|
| **T1** KoKo SFTP | 资产已授权 SFTP | ✅ | ❌ | `sftp -P 2222` 连堡垒机，按资产目录定位目标路径，**不进交互菜单**；一次连接可顺序传多台，省会话 |
| **T2** KoKo 两跳 | 资产 + 目标内网可达 | ✅ | ✅ | 令牌登录 KoKo → `scp` 到目标 → `ssh` 执行 |
| **T3** 作业中心快捷命令 | 作业中心权限、命令未被黑名单拦 | ❌ | ✅ | 批量命令 + 执行历史，天然留审计 |
| **T4** 直连 SSH/SFTP | VPN + 目标 22 可达 | ✅ | ✅ | 无堡垒机现场，也用于验证引擎与通道解耦 |
| **L3** 交接单 | 只有 UI 可用 | ⚠️ | ⚠️ | 插件把能做的做完，剩下「一条命令」交给人 |

**选路优先级**（由 `probe()` 自动决定，写进报告）：

```
有 T4 直连              → T4（最快，无审计负担）
否则 T1 + T3            → 主路径（上传 + 作业中心执行）
否则 T1 + T2            → 备路径（上传 + 两跳执行）
否则 仅 T1              → 传文件 + 交接单（激活人工）
否则 L3                 → 全交接单（含产物 SHA256 与一键脚本）
```

> 说明：没有制品库时，**上传必然经过堡垒机**，无法像制品库方案那样把上传从瓶颈里摘出去。这是本方案的硬约束，不做假装。

---

## 6. 多项目：两层配置

多项目的复杂度来自「同一台堡垒机、不同资产、不同构建方式、不同重启方式」。因此配置分两层：

**实例层**（`~/.dsh/deploy/infra.json`，或 profile 级）——跨项目复用，不含项目业务信息：

```jsonc
{
  "jms-oa": {
    "kind": "jumpserver",
    "baseUrl": "https://jms.example.com",
    "apiVersion": "auto",                  // auto → 探测 v3/v4
    "auth": { "kind": "jumpserver.accessKey", "credential": "jms/oa-ak" },
    "sshPort": 2222,                       // KoKo 入口
    "defaults": { "account": "app", "sftpAssetMode": "dir" }
  },
  "office-direct": {
    "kind": "ssh",
    "hosts": [{ "host": "10.1.2.3", "credential": "deploy/app-1" }]
  }
}
```

**项目层**（项目根 `.dsh/deploy.json`，进仓库，不含密钥）——引用实例，描述本项目怎么构建/上传/重启：

```jsonc
{
  "profiles": {
    "test": {
      "infra": "jms-oa",
      "build": { "kind": "maven", "options": { "args": ["-DskipTests"] } },
      "artifact": { "pick": ["target/*.jar"], "exclude": ["*-sources.jar"] },
      "target": { "asset": "10.1.2.3", "account": "app", "remoteDir": "/opt/app", "fileName": "app.jar" },
      "activate": { "kind": "nohup", "options": { "startCmd": "sh start.sh", "pollKeyword": "app.jar" } },
      "verify": { "kind": "http", "options": { "url": "http://127.0.0.1:8080/health" } }
    },
    "prod": { "inherit": "test", "confirm": { "prod": true } }
  }
}
```

**`deploy init`（多项目的真正减负点）**：扫描工作区自动识别 `pom.xml` / `build.gradle` / `package.json` / `pyproject.toml` / `Dockerfile`，生成候选 profile，人确认后写入。新项目接入从「读一遍文档」变成「回答 3 个问题」。

#### 6.1 首个验收项目 mktms（实测事实，2026-12-16）

| 项 | 实测 |
|---|---|
| 路径 / 版本库 | `D:\A-vtra\code\mktms\trunk\mktms`，**SVN**（`svn://svn.vtradex.net/repos/mktms`，r850333），非 Git |
| 技术栈 | Maven + Spring Boot（`thorn-forest` 2.0.3-SNAPSHOT），artifactId `mktms` |
| 产物 | `target/mktms.jar`（Spring Boot repackage，`finalName=${project.name}`）≈ **322 MB**；同目录还有 3 MB 的薄包与 sources 包 |
| 激活方式 | 远端 `./start.sh` + 进程关键字轮询（与 yrjjtms 同构） |
| 现有部署配置 | **暂无** `.claude/deploy-envs.json` → M1 即首次接入，可直出新格式，无迁移负担 |
| 页面编译 | 同组织 yrjjtms 用 `tf-configurator-cli.bat`（`deploy-test` → `deploy` + license）；mktms 资源目录为 `config/page`、`config/pageWorkflow`，**from/to 待确认** |

**这四条直接改变了设计**：

1. **版本信息要抽象**：manifest 里的 `commit sha` 改为 `VcsProvider`（git / svn / none），svn 取 `svn info --show-item revision`。
2. **大产物是主风险**：322 MB × N 台 × 串行，堡垒机 SFTP 常见 1–5 MB/s，单台 1–5 分钟；MFA 会话可能撑不住 → 必须「同哈希跳过 / 偏移续传 / `.new` 原子替换」。
3. **构建是命令序列，不是 Maven 假设**：页面编译（tf-configurator）是配方里的第一步，不能写死在引擎里。
4. **产物选择要显式**：`target/*.jar` 会同时命中胖包、薄包、sources 包 → 配方必须写死文件名或排除规则。

**隔离**：每个项目独立运行记录与历史；工具接口一律带项目路径，绝不跨项目猜测。

---

## 7. 引擎强制的不变量（把提示词规矩变成代码）

- 严格**串行**，多台目标不并行；fail-fast，剩余目标标「未部署」。
- 备份命名 `.bak.<时间戳>`；**回滚是显式动作**，不自动回滚（自动回滚容易把小故障放大）。
- 重启后轮询新 PID 时**排除旧 PID 集合**（否则会误判成功）。
- 临时脚本/临时目录无论成败都清理。
- 非致命中间错误记日志不阻断；**连接失败 / 目录不存在 / 上传失败立即终止**。
- `prod` 必须带当次确认参数，否则工具直接拒绝执行。
- 未知版本或未知能力：**拒绝猜测**，落报告并降级。

---

## 8. JumpServer 适配器边界

全部产品细节收在 `adapters/jumpserver/`：

| 关注点 | 处理 |
|---|---|
| **版本差异 v3 / v4** | 启动时探测（`/api/docs/` 与端点可用性），生成 endpoint map；两种版本对引擎暴露同一接口（`apiVersion: "auto"`） |
| **认证** | 实现 A1 / A2 / A3 三个 AuthProvider，共享同一 session 抽象（header 或 cookie+CSRF） |
| **连接令牌** | 走 `authentication/connection-token` 换取一次性令牌，`JMS-<token-id>` 作为 SSH 用户名；用完即失效 |
| **SFTP 资产目录** | 支持「资产目录模式」直接定位目标路径（避免进交互菜单）；路径映射规则以实例实测为准 |
| **作业中心** | 快捷命令下发 `activate`/`verify` 脚本；受「批量命令执行」开关与命令黑名单约束，被拦时自动降级到 T2 |
| **审计友好** | 所有远端动作以脚本文本 + SHA256 记录；命令内容与产物哈希可回溯 |

---

## 9. 安全红线

- 密码、AK、Token、OTP、会话 Cookie **一律不进配置文件与日志**；只存 DSH 凭据缝，OTP 只存在内存。
- 日志脱敏：URL 中的 query token、命令中的 `export PASSWORD=...` 统一遮蔽。
- 默认 **dry-run**：`deploy_plan` 只打印将要做什么；真执行需显式 `deploy_run`。
- 生产环境：二次确认 + 强制先打印 diff（产物 vs 远端当前文件哈希）。
- 不连接任何数据库；不读取目标机业务数据，只做文件与进程层操作。

---

## 10. 里程碑与验收

| 里程碑 | 内容 | 验收标准 |
|---|---|---|
| **M0**（0.5 天） | 只读探测：实例版本、AK 可用性、SFTP 资产目录、作业中心权限、资产账号 sudo | 输出一份能力报告，明确每个现场落在哪条路径；**不改任何配置、不连生产** |
| **M1**（3 天） | 引擎 + SPI + Recipe + 直连 T4 + `deploy init` + 5 个工具 | 在一个真实项目上完成一次全自动部署，替换现有 `app-release` skill |
| **M2**（2 天） | 面板：项目/环境卡片、能力报告、实时日志、历史、回滚 | 面板完成一次部署 + 一次回滚，与工具共用同一运行记录 |
| **M3**（4 天） | `jumpserver` 适配器：v3/v4、A1/A2/A3、T1/T2/T3、会话复用与断点续跑 | 有 MFA / 无 MFA 两个现场各跑通一次真部署 |
| **M4**（可选） | 批量目标、通知、Playbook、`docker`/`pm2`/`systemd` 配方补齐 | — |

**测试策略**

- 单测：manifest、回滚决策、能力选路、配方解析（纯函数，无网络）。
- 集成：本地起一个**假 JumpServer**（实现 `/api` 子集 + SFTP 假目录），覆盖 A1/A3 与降级路径。
- 负控：故意破坏一条能力（如关掉 SFTP），验证引擎按预期降级而不是假成功。

---

## 11. 风险与未知（M0 必须量掉）

| # | 风险 | 影响 | 探测方法 |
|---|---|---|---|
| R1 | MFA 是否拦「连接令牌消费」 | 决定 T2 能否在 MFA 现场全自动 | AK 建令牌 → `JMS-<id>` 登录 KoKo 2222 |
| R2 | 作业中心在 v3/v4 权限模型不同，且命令黑名单可能拦重启命令 | T3 不可用 | 调 `/api` 判 200/403；看黑名单配置 |
| R3 | SFTP 资产目录路径映射在 v3/v4 不一致 | T1 需按实例配置前缀 | `sftp -P 2222` 后 `ls` 根目录观察结构 |
| R4 | 会话时长可能短于一次部署 | 中途过期 | 观察 `SESSION` 策略；验证断点续跑 |
| R5 | 目标机账号无 sudo / 无 systemd 权限 | 激活失败 | 远端 `id`、`systemctl --user` 测一次 |
| R6 | 资产未授权 SFTP 协议 | T1 不可用 | `perms/users/self/assets` 看协议字段 |
| R7 | 322 MB 胖包 + MFA 短会话 | 部署中途会话过期、上传超时 | 实测单台上传耗时；验证偏移续传与断点续跑 |
| R8 | 项目是 SVN 且可能离线 | manifest 取不到版本号 | 取不到时写 `vcs: unknown` 并继续，不阻断 |

---

## 12. 待定决策

1. **M1 用哪个项目验收**（需要你指定一个真实项目，最好现在就能部署的）。
2. **JumpServer 实例清单与版本**（每个实例一条：地址、v3/v4、是否 MFA、AK 是否可申请）。
3. **M0 是否授权我连这些实例做只读探测**（只调 GET / 登录一次，不做任何写操作）。

---

## 13. M0 实测结果（2026-12-16，只读）

实例：`https://10.52.127.18/`，**v5.2.1-ce**（社区版，XPACK 未启用，Lina UI）。API 走 `/api/v1`；`/api/v2` 不存在。

| 项 | 实测 | 对设计的影响 |
|---|---|---|
| 认证 | 全局 MFA 关闭（`SECURITY_MFA_AUTH=0`），**用户级 MFA 开启（otp）**；`SECURITY_MFA_VERIFY_TTL=3600` | MFA 是「用户属性 + 实例策略」的组合，必须探测后记录，不能硬编码 |
| 会话 | `SESSION_EXPIRE_AT_BROWSER_CLOSE=true`，`SECURITY_MAX_IDLE_TIME=180` 分钟 | 会话是短命的，断点续跑必须做 |
| 目标资产 | `tms_test_app` / 10.52.127.225，协议 **ssh + sftp（均 22）**，`sftp_home=/tmp` | SFTP 落点被限制在 `/tmp`，装到 `/opt` 需要第二跳 |
| 授权账号 | `TMS`，**username=root**，密码型密钥；动作 connect/upload/download/delete/share，无工单门禁 | 部署以 root 执行；权限足够但风险高 |
| 上传限制 | **`FILE_UPLOAD_SIZE_LIMIT_MB=200`**，而 mktms 产物 **322 MB** | **单包直传会被拒**：需分片、或走直连、或先压缩拆分 |
| 命令执行 | `SECURITY_COMMAND_EXECUTION=true`；黑名单 `reboot/shutdown/poweroff/halt/dd/half/top` | 重启脚本不能出现这些词（`./start.sh` 安全） |
| 连接令牌 | `CONNECTION_TOKEN_REUSABLE=false` | 一次性令牌，每次连接都要新申请 |
| 作业中心 | `/api/v1/ops/jobs/` 200、`/api/v1/ops/job-executions/` 200（空列表） | T3 通道可读；实际执行待验证 |
| 审计 | `/api/v1/audits/login-logs/` 403 | 普通用户看不到审计，别依赖它做校验 |
| 网络 | 堡垒机 `:2222` = `SSH-2.0-JumpServer`；目标机 `:22` 从开发机**直连可达** | T4 路线成立，可作为 M1 先跑通的通道 |

### 13.1 写探测结果（2026-12-16，已授权）

| 探测 | 结果 | 结论 |
|---|---|---|
| **R1：MFA 是否拦连接令牌** | `POST /api/v1/authentication/connection-token/`（`asset` + `account` + `connect_method=ssh_client`）→ **201**，`value` 16 位，TTL **299 秒**，`is_reusable=false`，`acl.requirements={}`、`mfa_methods=[]`；随后用 `JMS-<token-id>` 登录 KoKo `:2222` → **0.87 秒连接成功，无 OTP 挑战**，拿到 root shell | **MFA 不拦令牌消费**。A3（Web 会话）+ 连接令牌 = 全自动，人只需在建会话时输一次 OTP |
| **T3：作业中心执行** | `POST /api/v1/ops/adhocs/` → **201**（有 `ops.add_adhoc` 权限）；`POST /api/v1/ops/jobs/` → **400 `is_periodic: 需要周期或定期设置`** | 作业模型强制「周期或定期」，**不能用来做一次性快速命令**；T3 需另找执行端点，M1 再定 |
| 环境 | 连接横幅 `Connecting to TMS(root)@10.52.127.225`；`id` → `uid=0(root)`；`hostname` → `tms_test_app`；内核 `4.18.0-240.el8`（RHEL/CentOS 8） | T2 两跳可用：SFTP 落 `/tmp` → shell 里 `mv` + 重启 |

**清理**：探测建的 adhoc 模板已删除（204，列表回到 0）；连接令牌是一次性的且 5 分钟内过期，删除接口返回 403（无删除权限），但已被消费即失效，无残留。

**对方案的三处修正**：
1. 本实例 **不需要 A1 访问密钥**：A3 + 令牌已能全自动，AK 只省掉「每小时一次 OTP」。
2. 令牌 TTL 仅 5 分钟 → 令牌要**按批次申请**（一次上传+执行），不能一个令牌用整场部署。
3. T3 不能按「快捷命令」设想实现，作业中心是**定时任务模型**；M1 里要么找 `job-executions` 的直接执行端点，要么放弃 T3，用 T2（KoKo shell）做执行层。

## 附：与既有资产的关系

- `~/.claude/skills/app-release/`（paramiko 9 步串行、`.bak.时间戳`、PID 排除旧 PID、fail-fast、多机逐台）→ 作为 **nohup + SSH 配方的语义蓝本**，逻辑平移进引擎，不再依赖 Python 与明文 `deploy-envs.json`。
- 本工作区 `dsh-multi-task` 插件（`ctx.tools` + 面板 + SSE 路由 + `ctx.credentials`）→ 作为**插件骨架与凭据缝**，不重复造。
