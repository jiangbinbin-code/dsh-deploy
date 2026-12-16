# dsh-deploy

给 DeepSeek Harness 用的**通用部署插件**：把「构建 → 打包 → 上传 → 备份 → 重启 → 验证」做成一条可配置的流水线，既能直连 SSH，也能经 JumpServer（连接令牌，不需要访问密钥）。

插件本身不含任何项目信息：项目怎么构建、产物是什么、传到哪、怎么重启，全部写在项目自己的 `.dsh/deploy.json` 里。

## 工具

| 工具 | 作用 |
|---|---|
| `deploy_targets` | 列出项目的 profile 和它引用的 infra 实例 |
| `deploy_plan` | 只读预览：会跑哪些命令、产物是谁、传到哪、走哪条通道 |
| `deploy_run` | 真执行：构建 → 哈希 → 上传 → `.bak.<时间戳>` → 重启 → 轮询新进程 |
| `deploy_status` | 最近一次运行的结果与日志尾部 |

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

### 3. 项目级：`<project>/.dsh/deploy.json`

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
