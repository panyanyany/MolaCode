# Webcoding

Webcoding 是一个面向本机 CLI Agent 的轻量级浏览器工作台。它通过 Web UI 连接本机的 Claude Code、Codex、OpenCode、GenericAgent、Hermes 等运行时，让你在桌面或手机浏览器里创建会话、切换项目、发送消息、查看流式输出并管理后台任务。

![Node.js](https://img.shields.io/badge/Node.js-18+-339933?logo=node.js&logoColor=white)


[English README](./README.en.md) | [更新日志](./CHANGELOG.md)

> 中文 README 是当前权威说明。`README.en.md` 可能滞后，更新前请优先参考本文档。

## 当前能力

- **多 Agent 会话**：支持 Claude、Codex、OpenCode、GenericAgent、Hermes 五类 Agent，新建会话时可选择 Agent、工作目录和权限模式。
- **Agent 控制菜单**：顶栏统一切换 Agent 与模式，避免多个分散控件造成状态不一致。
- **会话管理**：支持创建、切换、重命名、删除、导入历史和后台任务恢复；侧边栏会话项显示最近更新时间。
- **项目与工作目录**：支持项目分组、虚拟项目、当前 cwd 展示、目录选择和 Git 状态面板。
- **后台运行**：浏览器断开后，后端继续监控 Agent 进程；任务完成后可同步结果并发送通知。
- **流式输出与活动展示**：统一处理文本、工具调用、runtime activity、费用和 token 使用量。
- **Codex Provider 切换**：支持 `local`、`native_provider`、`template` 三种 Codex Provider 来源。
- **本地历史导入**：Claude 可导入 `~/.claude/projects/` 会话，Codex 可导入 `~/.codex/sessions/` rollout 历史。
- **图片附件**：每条消息最多 4 张图片，支持 PNG/JPG/WebP/GIF，单张上限 10 MB，过期附件自动清理。
- **快捷输入**：支持斜杠命令、快捷消息分组、语音输入、移动端输入适配。
- **移动端访问**：响应式布局、PWA meta、移动端 Agent/模式选择和 Cloudflare Tunnel 二维码。
- **通知与远程访问**：支持 PushPlus、Telegram、Server 酱、飞书机器人、QQ Qmsg、Cloudflare Tunnel、Tailscale 和 Nginx 反代。
- **本地 API 桥接**：提供 OpenAI 兼容的本地 API 桥接能力，主要面向高级集成场景。

## Agent 支持矩阵

| Agent | 当前状态 | 主要能力 | 说明 |
|------|----------|----------|------|
| Claude | 完整支持 | 会话续接、后台任务、工具流、导入本地历史、模型/Provider 设置 | 默认 Agent，能力最完整。 |
| Codex | 完整支持 | 会话续接、后台任务、rollout 导入、Provider 三模式、compact carryover | Provider 设置见 `.devguide/codex-provider-switch.md`。 |
| OpenCode | 可用 | JSON 输出解析、后台任务、附件转发、模型透传 | 依赖本机 `opencode` CLI 配置。 |
| GenericAgent | 可用但偏集成型 | 通过 bridge 启动 GenericAgent runtime | 需要配置 `GENERICAGENT_BRIDGE_PATH` 和 Python 环境。 |
| Hermes | 可用但偏集成型 | 通过 Hermes gateway/turn runner 执行 | 需要配置 `HERMES_AGENT_ROOT` 和 Python 环境。 |

## 前提条件

- Node.js 18+。
- `pnpm`。
- 至少安装一种本机 CLI Agent。

常用安装示例：

```bash
npm install -g @anthropic-ai/claude-code
npm install -g @openai/codex
```

OpenCode、GenericAgent、Hermes 需要按各自项目完成本机配置；Webcoding 只负责调用本机 runtime，不托管它们的账号和依赖。

## 快速开始

### 一键安装

Linux / macOS：

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/panyanyany/MolaCode/main/install.sh)
```

Windows PowerShell：

```powershell
$s = irm https://raw.githubusercontent.com/panyanyany/MolaCode/main/install.ps1; Invoke-Expression $s
```

安装脚本会提供安装、启动、更新、卸载等菜单。首次启动时，如果没有密码配置，会自动生成 12 位随机密码并打印到控制台，登录后需要立即修改。

### 手动安装

Linux / macOS：

```bash
git clone https://github.com/panyanyany/MolaCode.git webcoding
cd webcoding
pnpm install
pnpm start
```

生产环境推荐使用 PM2 管理常驻后端：

```bash
pnpm install --frozen-lockfile
pnpm prod
pnpm daemon save
```

Windows：

```cmd
git clone https://github.com/panyanyany/MolaCode.git webcoding
cd webcoding
pnpm install
pnpm start
```

也可以双击 `start.bat` 启动 Windows 版本。

启动后访问 `http://localhost:8002`（可用 `PORT` 环境变量覆盖）。

## 运行方式

| 命令 | 用途 | 默认端口 | 默认数据目录 |
|------|------|----------|--------------|
| `pnpm start` | 本地启动 | `8002` | `config-ts`、`sessions-ts`、`logs-ts` |
| `pnpm dev` | 前后端一起进入 watch 开发模式 | `8002` | `config-ts`、`sessions-ts`、`logs-ts` |
| `pnpm dev:server` | 后端 watch 开发模式；启用普通 CSS 变更自动刷新 | `8002` | `config-ts`、`sessions-ts`、`logs-ts` |
| `pnpm dev:frontend` | 前端 watch 构建 | 不启动后端 | 生成 `public/app.next.js` |
| `pnpm build` | 前端生产构建 | 不启动后端 | 生成 `public/app.next.js` |
| `pnpm daemon <start\|stop\|restart\|status\|logs\|save\|delete>` | PM2 生产服务生命周期管理 | `8002` | `config-ts`、`sessions-ts`、`logs-ts` |
| `pnpm prod` | 构建前端并启动/重启生产常驻后端 | `8002` | `config-ts`、`sessions-ts`、`logs-ts` |

> 注意：`pnpm dev`、`pnpm dev:server`、`pnpm dev:frontend` 依赖 bash 脚本，Windows 原生 PowerShell/cmd 不支持，请在 WSL 中运行。

当前后端入口是 `server.ts`。服务启动时会打印监听地址，例如：

```text
[webcoding-ts] listening on http://localhost:8002
[webcoding-ts] listening on http://192.168.1.5:8002
```

### PM2 生产常驻

项目使用 `ecosystem.config.cjs` 定义生产进程 `webcoding-server`。PM2 只管理 Webcoding 的主后端，使用单实例 `fork` 模式；Codex app-server 仍由 Webcoding 按会话动态启动和回收，不单独注册为 PM2 应用。

```text
PM2
└── webcoding-server
    └── server.ts
        ├── Codex app-server（session-A）
        └── Codex app-server（session-B）
```

常用命令：

```bash
pnpm prod            # 构建前端并首次启动（已有实例则重启）
pnpm daemon status   # 查看状态
pnpm daemon logs     # 查看日志
pnpm daemon stop     # 停止服务
pnpm daemon restart  # 不重新构建，直接重启
```

首次设置开机自启：

```bash
pnpm exec pm2 startup
pnpm daemon save
```

执行 `pm2 startup` 后，必须按照终端输出执行对应的系统命令。生产环境不要同时运行 `pnpm start`、`pnpm daemon` 和 PM2，否则会发生端口或数据目录竞争。

## 配置

### 环境变量

| 变量 | 必填 | 默认值 | 说明 |
|------|:---:|--------|------|
| `CC_WEB_PASSWORD` | 否 | 自动生成 | Web 登录密码；首次启动会迁移到 `auth.json`。 |
| `PORT` | 否 | `8002` | 服务监听端口。 |
| `HOST` | 否 | `0.0.0.0` | 服务监听地址。 |
| `CC_WEB_CONFIG_DIR` | 否 | `./config-ts` | 配置目录。 |
| `CC_WEB_SESSIONS_DIR` | 否 | `./sessions-ts` | 会话目录。 |
| `CC_WEB_LOGS_DIR` | 否 | `./logs-ts` | 日志目录。 |
| `CC_WEB_PUBLIC_DIR` | 否 | `./public` | 静态资源目录。 |
| `CLAUDE_PATH` | 否 | `claude` | Claude CLI 路径。 |
| `CODEX_PATH` | 否 | `codex` | Codex CLI 路径。 |
| `OPENCODE_PATH` | 否 | `opencode` | OpenCode CLI 路径。 |
| `GENERICAGENT_BRIDGE_PATH` | 否 | 项目内默认路径 | GenericAgent bridge 脚本路径。 |
| `GENERICAGENT_PYTHON` | 否 | `python3` | GenericAgent Python 解释器。 |
| `HERMES_AGENT_ROOT` | 否 | 项目内默认路径 | Hermes agent 根目录。 |
| `HERMES_PYTHON` | 否 | 自动探测 | Hermes Python 解释器。 |
| `PUSHPLUS_TOKEN` | 否 | 空 | PushPlus Token；首次启动可迁移到通知配置。 |
| `CLOUDFLARED_PATH` | 否 | 自动安装路径 | Cloudflare Tunnel 二进制路径。 |

`CC_WEB_*` 前缀保留用于兼容旧版本配置，不影响当前 `Webcoding` 品牌名。

### Web UI 设置

侧边栏底部的设置入口用于管理：

- 登录密码。
- 通知渠道。
- Claude/Codex/OpenCode 等 Agent 相关设置。
- Codex Provider 模式。
- 远程访问与 Cloudflare Tunnel。
- 项目、快捷消息等本地配置。

配置文件默认保存在 `config-ts/`。常见文件包括：

```text
config-ts/auth.json
config-ts/codex.json
config-ts/model.json
config-ts/notify.json
config-ts/projects.json
config-ts/quick-messages.json
```

## Codex Provider

Codex 支持三种 Provider 来源：

- `local`：完全跟随本机 `~/.codex/config.toml`。
- `native_provider`：读取本机 Codex provider 列表，只覆盖 `model_provider`。
- `template`：使用 Webcoding 的 Provider 模板，生成隔离 runtime 配置。

Webcoding 不写回 `~/.codex/config.toml`，也不托管 Provider API Key。详细维护说明见 `.devguide/codex-provider-switch.md`。

## 通知与远程访问

### 通知渠道

| 通知方式 | 所需配置 | 获取方式 |
|----------|----------|----------|
| PushPlus | Token | pushplus.plus |
| Telegram | Bot Token + Chat ID | BotFather + getUpdates |
| Server 酱 | SendKey | sct.ftqq.com |
| 飞书机器人 | Webhook URL | 飞书群机器人配置 |
| QQ Qmsg | Key | qmsg.zendee.cn |

### Cloudflare Tunnel

设置面板 → 远程访问：

1. 点击安装 `cloudflared`。
2. 点击开启 Tunnel。
3. 等待公网 HTTPS 地址和二维码出现。
4. 手机扫码或复制链接访问。

Tunnel 使用 Cloudflare Quick Tunnels，不需要自备域名或账号。每次启动会获得随机域名。

### Tailscale

如果设备都在自己的 Tailscale 网络里，可以直接访问电脑的 Tailscale IP，例如：

```text
http://100.x.y.z:8001
```

## 开发与验证

常用验证命令：

```bash
pnpm test
pnpm check
pnpm build
```

更完整的回归验证：

```bash
pnpm run regression
pnpm regression --server=ts
```

推荐提交前至少运行：

```bash
pnpm lint && pnpm check && pnpm test
```

如果改了前端构建或样式，再补跑：

```bash
pnpm build
```

## 项目结构

```text
webcoding/
├── server.ts                 # TypeScript 后端入口
├── srv/                      # 后端模块：sessions、process runner、runtime adapters、settings、tunnel 等
├── src/                      # 前端 TypeScript 源码
│   ├── app.ts                # 前端装配入口
│   ├── session/              # 会话缓存、加载、历史窗口与切换逻辑
│   ├── ui/                   # UI 模块：sidebar、settings、git、chat、agent control 等
│   └── ws/                   # WebSocket 前端连接与消息处理
├── lib/                      # 运行时兼容层和历史解析工具
├── public/                   # 静态资源与构建产物
│   ├── app.next.js           # 前端构建产物
│   ├── tw.css                # Tailwind 构建产物
│   └── styles/               # 拆分后的 CSS
├── scripts/                  # 回归脚本、mock CLI、测试
│   └── tests/                # node:test 单元/集成测试
├── config-ts/                # 默认配置目录
├── sessions-ts/              # 默认会话目录
├── logs-ts/                  # 默认日志目录
├── deploy/                   # systemd、LaunchAgent 等部署模板
├── .devguide/                # 面向维护者的专题设计文档
├── docs/                     # 长期迁移/集成文档
├── package.json
└── README.md
```

## 架构概览

### 前端

前端源码在 `src/`，通过 `pnpm build`（`scripts/build.ts`，esbuild + tailwind）构建到 `public/app.next.js`。主要模块：

- `src/ui/chat/*`：消息渲染、流式输出、工具调用、附件和滚动。
- `src/ui/sidebar.ts`：项目和会话列表。
- `src/ui/agent-control-menu.ts`：Agent/模式切换。
- `src/ui/settings.ts`：设置面板。
- `src/ws/handlers.ts`：服务端消息应用。
- `src/session/*`：会话缓存、快照应用、历史窗口合并。

### 后端

后端入口是 `server.ts`，业务模块在 `srv/`：

- `srv/sessions.ts`：会话文件、列表、历史分页、导入和重命名。
- `srv/process-runner.ts`：消息执行、后台进程、停止、恢复和完成事件。
- `srv/*-runtime.ts`：不同 Agent 的 runtime adapter。
- `srv/model-config.ts`、`srv/settings-handlers.ts`：配置与设置接口。
- `srv/tunnel.ts`：Cloudflare Tunnel 管理。
- `srv/ws-dispatch.ts`、`srv/ws-heartbeat.ts`：WebSocket 消息分发与保活。

### 进程模型

```text
浏览器 ← WebSocket → server.ts ← process runner → 本机 CLI Agent
```

- 每条用户消息根据会话 Agent 选择对应 runtime。
- 运行中的任务可在浏览器断开后继续执行。
- 任务状态、输出、费用、token、runtime activity 会同步到前端。
- 服务重启后会尝试恢复仍在运行的进程。

### 重启后的任务恢复

- 普通 detached CLI 任务会把 PID 和输出保存在 `sessions-ts/<sessionId>-run/`，服务重启后会扫描运行目录；如果子进程仍存活，Webcoding 会重新接管并继续监控。
- 如果普通 CLI 子进程已经结束，服务会读取剩余输出并完成会话落盘。
- Codex app-server 是 Webcoding 管理的子进程。服务优雅退出时会主动回收这些子进程，因此重启不会从原 turn 自动断点续跑。
- Codex 的 thread ID 会持久化，重启后下一次发送消息可以恢复上下文，但不能自动恢复尚未完成的 turn。
- 启动时会消费 `sessions-ts/<sessionId>-run/codex-active.json` 活动标记；如果发现服务重启前存在未完成的 Codex turn，会在会话中显示“已中断”和一次性“重试中断的 Codex 任务”入口。
- 点击重试后，系统只使用历史中的最后一条用户请求重新执行，不会自动重放未完成 turn，也不会把工具调用或工具结果重复注入上下文。
- 生产发布建议先等待 Codex 任务完成，再执行 `pnpm prod`；机器崩溃或强制终止后，需要在界面中手动重试中断的 Codex 请求。

## 数据目录

默认运行目录：

```text
config-ts/     # 配置
sessions-ts/   # Webcoding 会话 JSON
logs-ts/       # 服务端和进程日志
```

`pnpm start`、`pnpm dev:server` 都使用 `*-ts` 目录。旧目录 `config/`、`sessions/`、`logs/` 仍可能存在于老安装或旧脚本中。

进程日志通常位于：

```bash
tail -f logs-ts/process.log
```

## 生产部署

### systemd

生产环境优先推荐使用上面的 PM2 方案。systemd 仅适用于不使用 PM2 的部署场景，不要让 systemd 和 PM2 同时管理同一个 `server.ts`。

创建 `/etc/systemd/system/webcoding.service`：

```ini
[Unit]
Description=Webcoding - Multi-Agent Web Workspace
After=network.target

[Service]
Type=simple
User=your-user
WorkingDirectory=/path/to/webcoding
ExecStart=/usr/bin/env bash -lc 'pnpm start'
Restart=on-failure
RestartSec=5
KillMode=process

[Install]
WantedBy=multi-user.target
```

`KillMode=process` 用于避免 systemd 重启 Node.js 服务时连带杀掉已经 detached 的 Agent 子进程。

```bash
sudo systemctl enable webcoding
sudo systemctl start webcoding
```

### PM2

PM2 生产配置位于 `ecosystem.config.cjs`，推荐使用项目命令管理：

```bash
pnpm prod
pnpm daemon status
pnpm daemon logs
pnpm daemon restart
```

发布新版本时先构建再重启：

```bash
pnpm install --frozen-lockfile
pnpm prod
```

PM2 负责主服务的自动重启、日志和开机恢复；Codex app-server 的会话生命周期仍由 Webcoding 业务层负责。

### macOS LaunchAgent

项目内提供模板：

```text
deploy/macos/com.webcoding.server.plist
```

使用前替换模板里的路径：

- `/absolute/path/to/pnpm`
- `/absolute/path/to/node/bin`
- `/absolute/path/to/webcoding`

加载：

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.webcoding.server.plist
launchctl kickstart -k gui/$(id -u)/com.webcoding.server
```

如果之前使用过旧名字：

```bash
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.ccweb.server.plist 2>/dev/null || true
```

### Nginx 反向代理

```nginx
server {
    listen 443 ssl;
    server_name your-domain.com;

    ssl_certificate     /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8001;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

### Windows

```cmd
cd webcoding
pnpm install
pnpm start
```

局域网内手机访问：

```text
http://电脑局域网IP:8001
```

远程访问优先使用 Cloudflare Tunnel 或 Tailscale。

## 限制与注意事项

- 各 Agent 的能力不完全一致。Claude 和 Codex 支持最完整，OpenCode、GenericAgent、Hermes 更依赖本机 runtime 环境。
- 删除会话的外部副作用按 Agent 不同而不同。执行删除前请阅读确认弹窗。
- Codex Provider 的 `local` 和 `native_provider` 模式不托管 API Key，只透传当前进程已有环境变量。
- GenericAgent 和 Hermes 的默认路径偏向本机集成环境，首次使用通常需要手动配置。
- 移动端不会在自动流程中强制聚焦输入框，避免安卓软键盘反复弹出。
- `README.en.md` 和部分历史 docs 可能滞后，维护时优先看 `README.md`、`.devguide/` 和代码。

## 更新记录

查看 [CHANGELOG.md](./CHANGELOG.md)。
