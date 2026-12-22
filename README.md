# dsh-deploy

给 DeepSeek Harness 用的**通用部署插件**：把「构建 → 打包 → 上传 → 备份 → 重启 → 验证」做成一条可配置的流水线，既能直连 SSH（Linux 或 Windows OpenSSH Server），也能经 JumpServer（连接令牌，不需要访问密钥）。

插件本身不含任何项目信息：项目怎么构建、产物是什么、传到哪、怎么重启，全部写在项目自己的 `.dsh/deploy.json` 里。

## 工具

| 工具 | 作用 |
|---|---|
| `deploy_targets` | 列出**当前 DSH 工作区**在「部署管理」页绑定的 profile（环境、主机、授权状态），只读 |
| `deploy_plan` | 只读预览：按当前工作区 + `env`（默认 `test`）解析唯一 profile，列出构建命令、产物、目标、授权与激活步骤 |
| `deploy_run` | 一键部署：按当前工作区 + `env` 解析 → 主机授权/生产确认门禁 → 构建 → 哈希 → 上传 → `.bak.<时间戳>` → 重启 → 轮询新进程；结果记入页面历史 |
| `deploy_status` | 最近一次运行的结果与日志尾部 |

### 一键部署解析规则（工具侧）

- 工作区来源：`exec.sessionId` 在 DSH `workspaceRegistry` 中的工作区记录（可用显式 `project` 根目录覆盖）。
- profile 来源：`$DSH_HOME/deploy/page.json` 中绑定该工作区的 profile（`workspaceId` 精确匹配，旧配置按 `projectRoot` 规范路径匹配；未绑定工作区的 profile 不参与）。
- 环境：`env` 省略时默认 `test`；`prod` 必须显式传 `env="prod"`，且只有用户明确要求生产部署时才传 `confirm="prod"`。
- 失败即停：工作区无配置、环境无匹配、同环境多个配置都报错并给出可操作提示，不会取第一个或跨工作区借用。
- 与页面一致的门禁：主机未授权（页面「授权本会话部署」）拒绝执行；生产 profile 未带 `confirm="prod"` 拒绝执行。

## 配置

### 1. 机器级：`$DSH_HOME/deploy/infra.json`

```jsonc
{
  "instances": {
    "jms-oa": {
      "kind": "jumpserver",
      "baseUrl": "https://10.0.0.18",
      "session": "deploy/jms-oa-session",   // 凭据名，内容为浏览器 Cookie 串
      "sshPort": 2222,
      "insecureTls": true,
      "defaults": { "account": "deploy" }
    },
    "office-ssh": {
      "kind": "ssh",
      "host": "10.1.2.3",
      "port": 22
    }
  }
}
```

### 2. 凭据：`$DSH_HOME/deploy/credentials.json`（0600）

```jsonc
{
  "deploy/jms-oa-session": "jms_sessionid=...; jms_csrftoken=...",
  "deploy/app-1": { "username": "root", "password": "..." }
}
```

**JumpServer 只需要 Web 会话 Cookie**：登录堡垒机后在开发者工具里复制 `jms_sessionid` 与 `jms_csrftoken`。会话过期时工具会明确报 `SESSION_EXPIRED`，重新复制即可——不会静默失败，也不需要访问密钥。

### 3. 项目级（旧）：`<project>/.dsh/deploy.json`

> 一键部署的工具路径与「部署管理」页统一以 `page.json` 中绑定工作区的 profile 为准；本节的 `.dsh/deploy.json` 仅保留给直接调用引擎/旧脚本的场景，工具不再读取它。

```jsonc
{
  "profiles": {
    "test": {
      "infra": "jms-oa",
      "chunkSizeMB": 100,
      "build": [
        { "kind": "command", "run": "mvn clean package -DskipTests" }
      ],
      "artifact": { "pick": ["target/demo-app.jar"] },
      "targets": [
        {
          "asset": "10.0.0.225",
          "account": "deploy",
          "remoteDir": "/opt/app",
          "fileName": "demo-app.jar",
          "processKeyword": "demo-app.jar"
        }
      ],
      "activate": {
        "kind": "nohup",
        "options": { "startCmd": "./start.sh", "pollTimeout": 300 }
      }
    }
  }
}
```

## 执行时强制的不变量

- 一台一台来；任何一台失败立即停止，后面的目标记为未部署。
- 覆盖前先留 `<文件>.bak.<时间戳>`。
- 重启后轮询到的新 PID **必须不在**重启前的 PID 集合里，否则不算成功。
- 上传先落临时文件，再 `mv` 到位，避免半截文件替掉正在用的包。
- `confirm: { prod: true }` 的 profile 必须显式传 `confirm="prod"`。

## 开发

```bash
npm install
npm test          # 纯逻辑单测，不连任何服务器
```

## 验证记录（2026-12-16）

| 项 | 证据 | 结论 |
|---|---|---|
| JumpServer 连接令牌 | `POST /api/v1/authentication/connection-token/` → 201（TTL 299s、一次性）；`JMS-<id>` 登 KoKo 2222 → 0.87s 拿到 root shell | **MFA 不拦令牌消费**，A3 + 令牌可全自动 |
| SSH 直连 | 10.0.0.14：密码认证建链、`mkdir`、SFTP 上传、远端 `sha256sum` 与本地一致、`rm -rf` 清理 | 传输层可用 |
| 主机指纹 TOFU | 首次连接记录 `10.0.0.14:22`；未知主机默认拒绝并给出指纹；指纹变更硬失败 | 不再裸连 |
| 构建链路 | demo-app `mvn clean package`（JAVA_HOME 指向 JDK 17）58s，产物 307.8 MB，SHA-256 计算完成 | 构建 + 产物链路成立 |
| 版本探测 | demo-app → `svn 850333`（工作副本根在上一层）；本仓库 → git sha | 子目录也能取到 |
| 页面组件 | 桩宿主加载真实 `client.js`：注册 `main:dsh-deploy` + `sidebar.panellist`，渲染出配置/表单/预检/历史，无运行时错误；授权门禁与历史展开用真实点击验证 | 客户端逻辑可用 |

### 未验证（需要环境或授权）

1. **`/deploy` 路由与侧栏入口的真实上线**：插件 fiber 需要一次 DSH 重启才会重新 `apply`。
2. **JumpServer 真机端到端**：需要一份有效会话 Cookie（`jms_sessionid` 为 HttpOnly）。
3. **真实发布/回滚**：需要确认可以重启测试环境应用；目前只做了 dry-run 与传输层探针。

### 重启后的验收顺序

```bash
curl -s http://127.0.0.1:61196/deploy/state | head -c 300   # 应返回 hosts/profiles/runs
```

1. 侧栏出现「部署」入口，点开是部署管理页；
2. 选 profile → 预检逐项绿/黄/红；
3. 「授权本会话部署」→ 主按钮可用；
4. dry-run 部署一次（只构建 + 哈希）；
5. 确认可动测试应用后，再真发布；失败用「回滚」还原最新 `.bak`。

## 管理页面

插件在宿主 `main` 面板注册一页「部署管理」，并在侧栏 `panellist` 里排在任务看板之后（`order: 60`）。
页面用**自己的配置文档** `~/.dsh/deploy/page.json`，不读写项目里的 `.dsh/deploy.json`：

```jsonc
{
  "version": 1,
  "hosts": [
    { "id": "h1", "name": "test-app", "kind": "ssh",
      "host": "10.0.0.14", "port": 22, "username": "user",
      "credential": "deploy/test-ssh", "acceptNewHost": true },
    { "id": "h2", "name": "demo-app-test", "kind": "jumpserver",
      "infra": "jms-oa", "asset": "10.0.0.225", "account": "deploy" }
  ],
  "profiles": [
    { "id": "p1", "name": "demo-app · 测试", "hostId": "h2", "env": "test",
      "build": [{ "kind": "command", "run": "mvn clean package -DskipTests" }],
      "artifact": "target/demo-app.jar", "remoteDir": "/opt/app", "fileName": "demo-app.jar",
      "startCmd": "./start.sh", "processKeyword": "demo-app.jar", "chunkSizeMB": 100 }
  ],
  "runs": []
}
```

### Windows 主机（SSH 直连）

主机表单选择「SSH 直连」后，把「操作系统」设为 **Windows**；服务器需启用
OpenSSH Server（提供 SSH 命令执行与 SFTP）以及 Windows PowerShell 5.1。

```jsonc
{
  "hosts": [
    { "id": "h1", "name": "win-app", "kind": "ssh", "os": "windows",
      "host": "10.0.0.30", "port": 22, "username": "deploy", "credential": "deploy/ssh-h1" }
  ],
  "profiles": [
    { "id": "p1", "name": "win-app · 测试", "hostId": "h1", "env": "test",
      "build": [{ "kind": "command", "run": "mvn clean package -DskipTests" }],
      "artifact": "target/demo-app.jar",
      "remoteDir": "C:\\apps\\demo", "fileName": "demo-app.jar",
      "startCmd": "start.ps1", "processKeyword": "demo-app.jar",
      "pollTimeout": 300, "verify": { "kind": "process" } }
  ]
}
```

- **启动脚本**：`startCmd` 只填真实脚本路径，支持 `.ps1`、`.bat`、`.cmd`；相对路径按
  `remoteDir` 解析。脚本自己负责停止旧进程并在后台启动新进程后返回，工具会等待脚本
  退出，再轮询「进程关键字」匹配的新 PID（不在重启前 PID 集合中）。
- **Windows 远程命令**：全部通过 `powershell.exe -EncodedCommand`（参数以 base64
  传入）执行，不依赖 SSH 默认 shell，也不拼接 cmd/PowerShell 引号。目录创建、备份
  `.bak.<yyyyMMddHHmmss>`、暂存文件替换、SHA-256 校验、进程查询、端口/HTTP 探活、
  回滚都使用 Windows 原生接口（`Get-FileHash`、`Win32_Process`、`TcpClient`、
  `HttpWebRequest` 等）。
- **上传**：先上传到 `<远端文件>.uploading`（分片时是 `.partNNN` 再合并），校验
  SHA-256 后用 `Move-Item -Force` 替换到最终位置。SFTP 路径优先使用 Windows
  OpenSSH 的 `/C:/...` 写法，旧版本不支持时对 `NO_SUCH_FILE`/`BAD_MESSAGE` 回退到
  `C:/...`。
- **范围限制**：Windows 仅支持 **SSH 直连**；JumpServer 的 Windows 资产不在支持
  范围内（配置校验会拒绝）。启动脚本不接收命令行参数，需要参数时在脚本内部处理。
- **验证**：已用本机 Windows PowerShell 5.1 真实执行生成的命令与完整引擎流程
  （本机文件传输替身）；尚未在真实远端 Windows OpenSSH 服务器上做过端到端部署。

页面 API（挂在宿主的 Web 服务器上）：

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/deploy/state` | 配置 + 进行中的运行 |
| PUT | `/deploy/state` | 保存配置（校验失败返回 `problems`） |
| POST | `/deploy/run` | `{ profileId, dryRun?, confirm? }`，立即返回 `runId` |
| GET | `/deploy/runs` | 历史运行 |

凭据走 DSH 凭据服务：引用名形如 `DSH_DEPLOY_<NAME>`，值是 JSON 字符串
（`{"username":"…","password":"…"}` 或 `{"privateKey":"…"}`）。服务不可用时回落到
`~/.dsh/deploy/credentials.json`（0600），所以测试与无服务宿主都能跑。

真实端到端验证见 `docs/plan.md` 的 M0 记录：JumpServer v5.2.1-ce 上，用 Web 会话创建一次性连接令牌，再以 `JMS-<token id>` 登录 KoKo 2222，0.87 秒连上目标机 root shell——**MFA 只把关会话创建，不拦令牌消费**。
