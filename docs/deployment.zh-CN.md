# 部署与运维指南

[English](./deployment.md) | **简体中文** | [返回 README](../README.zh-CN.md)

本文档介绍 **MolaCode** 的生产常驻运行、远程访问、完成通知、数据目录管理及重启恢复机制。

---

## 1. PM2 生产常驻（推荐）

项目通过 `ecosystem.config.cjs` 定义生产进程 `webcoding-server`，默认以单实例 `fork` 模式在 `8002` 端口运行 `server.ts`。

> **注意**：当前会话、WebSocket 连接和运行态状态维护在单进程内存中，生产环境请务必保持**单实例（`fork` 模式）**，不要启用 PM2 cluster 模式，也不要让 `pnpm start`、`systemd` 和 PM2 同时管理同一份数据目录。

```text
PM2
└── webcoding-server (server.ts)
    ├── Claude Code CLI 子进程
    ├── Codex app-server（按活跃会话动态管理）
    ├── OpenCode 受管 HTTP 服务
    └── Antigravity ACP 子进程
```

### 常用命令

```bash
# 首次构建并启动（版本升级时同样执行此命令）
pnpm install --frozen-lockfile
pnpm prod

# 日常管理
pnpm daemon status
pnpm daemon logs
pnpm daemon restart
pnpm daemon stop
pnpm daemon delete
```

### 开机自启

```bash
pnpm exec pm2 startup
# 按终端输出执行对应的系统命令后，再保存当前进程列表：
pnpm daemon save
```

---

## 2. 远程访问

### Cloudflare Quick Tunnel（内置一键开启）

无需自备域名或 Cloudflare 账号：

1. 在 MolaCode 页面打开 **设置 → 远程访问**。
2. 点击 **安装 `cloudflared`**（自动识别系统与架构并下载）。
3. 点击 **开启 Tunnel**。
4. 手机扫描生成的二维码或复制公网 HTTPS 地址即可访问。

每次启动 Quick Tunnel 都会分配一个新的随机 `*.trycloudflare.com` 域名。

### Tailscale（推荐私网直连）

如果电脑与手机位于同一个 Tailscale 网络中，直接访问电脑的 Tailscale IP 即可：

```text
http://100.x.y.z:8002
```

### Nginx 反向代理（自定义域名 + HTTPS）

请务必启用 WebSocket 升级头并配置较长超时时间：

```nginx
server {
    listen 443 ssl http2;
    server_name your-domain.com;

    ssl_certificate     /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8002;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

---

## 3. 任务完成通知

在 **设置 → 通知** 中配置（落盘至 `config-ts/notify.json`，界面中自动脱敏展示 Token）：

| 渠道 | 必填配置 | 获取方式 |
|------|----------|----------|
| **PushPlus** | Token | [pushplus.plus](https://www.pushplus.plus/) |
| **Telegram** | Bot Token + Chat ID | [@BotFather](https://t.me/BotFather) + `getUpdates` |
| **Server 酱** | SendKey | [sct.ftqq.com](https://sct.ftqq.com/) |
| **飞书机器人** | Webhook URL（需 HTTPS） | 飞书群 → 设置 → 群机器人 |
| **QQ（Qmsg）** | Key | [qmsg.zendee.cn](https://qmsg.zendee.cn/) |

---

## 4. 其他系统托管方式

### Linux（`systemd`）

仅在不使用 PM2 时采用。创建 `/etc/systemd/system/molacode.service`：

```ini
[Unit]
Description=MolaCode - Multi-Agent Web Workspace
After=network.target

[Service]
Type=simple
User=your-user
WorkingDirectory=/path/to/MolaCode
ExecStart=/usr/bin/env bash -lc 'pnpm start'
Restart=on-failure
RestartSec=5
KillMode=process

[Install]
WantedBy=multi-user.target
```

`KillMode=process` 可避免重启 Node.js 主服务时连带杀掉已 detached 的 CLI Agent 子进程。

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now molacode
```

### macOS（`LaunchAgent`）

仓库内提供了模板 `deploy/macos/com.webcoding.server.plist`。将其中的占位路径（`/absolute/path/to/pnpm`、`/absolute/path/to/node/bin`、`/absolute/path/to/webcoding`）替换为实际绝对路径后加载：

```bash
cp deploy/macos/com.webcoding.server.plist ~/Library/LaunchAgents/com.webcoding.server.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.webcoding.server.plist
launchctl kickstart -k gui/$(id -u)/com.webcoding.server
```

### Windows

直接在 PowerShell 或命令提示符运行：

```cmd
cd MolaCode
pnpm install
pnpm start
```

也可以直接双击 `start.bat` 启动。局域网手机访问请使用 `http://<电脑局域网IP>:8002`（确保防火墙放行 `8002` 端口），远程访问优先使用 Cloudflare Tunnel 或 Tailscale。

---

## 5. 数据目录与日志维护

默认所有运行数据保存在仓库根目录的 `*-ts` 目录中：

```text
config-ts/     # auth.json、model.json、notify.json、projects.json、quick-messages.json、debug-settings.json
sessions-ts/   # 会话 JSON、事件日志与临时附件（_attachments/）
logs-ts/       # process.log（JSONL 生命周期日志）与 PM2 日志
```

- 可通过 `CC_WEB_CONFIG_DIR`、`CC_WEB_SESSIONS_DIR`、`CC_WEB_LOGS_DIR` 自定义存储位置。
- 单个会话事件日志超过 `8 MB` 时，会在启动及每 5 分钟自动压缩为检查点。
- `logs-ts/process.log` 超过 `50 MB` 自动轮转，历史日志默认保留 14 天。
- 查看实时运行日志：

```bash
tail -f logs-ts/process.log
```

---

## 6. 服务重启与任务恢复边界

- **Detached CLI 任务（如 Claude Code）**：PID 与输出流保存在 `sessions-ts/<sessionId>-run/`；服务重启后若子进程仍在运行会自动重新接管，若已结束会补读剩余输出并完成会话落盘。
- **受管子进程运行时（Codex app-server、OpenCode、Antigravity）**：服务优雅退出时会主动回收受管子进程，防止残留孤儿进程；原生会话/线程 ID 会持久化保存，下次发送消息可无缝续接上下文。
- **运行中意外中断**：若服务在受管回合尚未结束时重启，MolaCode 会保留已收到的流式内容并标记该轮“已中断”，不会擅自自动重放有副作用的任务；用户直接在原会话继续发送即可。
- **发布建议**：升级构建并执行 `pnpm prod` 或 `pnpm daemon restart` 前，建议先等待当前活跃任务结束。
