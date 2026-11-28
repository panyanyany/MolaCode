# Deployment & Operations Guide

**English** | [简体中文](./deployment.zh-CN.md) | [Back to README](../README.md)

This guide covers production process management, remote access, notifications, data directories, and restart recovery behavior for **MolaCode**.

---

## 1. Production Daemon with PM2 (Recommended)

MolaCode ships with `ecosystem.config.cjs`, configured to run `server.ts` as a single `fork`-mode PM2 process named `webcoding-server` on port `8002`.

> **Important**: Session, WebSocket, and active runtime state live in a single server process. Always run **1 instance (`fork` mode)**—do not enable PM2 cluster mode, and do not run `pnpm start`, `systemd`, and PM2 against the same data directory simultaneously.

```text
PM2
└── webcoding-server (server.ts)
    ├── Claude Code CLI subprocesses
    ├── Codex app-server (per active session)
    ├── OpenCode managed HTTP services
    └── Antigravity ACP subprocesses
```

### Common Commands

```bash
# Initial build & start (or rebuild & restart on upgrades)
pnpm install --frozen-lockfile
pnpm prod

# Lifecycle management
pnpm daemon status
pnpm daemon logs
pnpm daemon restart
pnpm daemon stop
pnpm daemon delete
```

### Auto-Start on Boot

```bash
pnpm exec pm2 startup
# Run the OS-specific command printed by pm2 startup, then:
pnpm daemon save
```

---

## 2. Remote Access

### Cloudflare Quick Tunnel (Built-In)

No domain or Cloudflare account required:

1. Open **Settings → Remote Access** in the MolaCode UI.
2. Click **Install `cloudflared`** (automatically downloads the binary for your OS/architecture).
3. Click **Start Tunnel**.
4. Scan the generated QR code or copy the public HTTPS URL.

Each Quick Tunnel session receives a new random `*.trycloudflare.com` URL.

### Tailscale (Recommended for Private Access)

If your computer and phone are on the same Tailscale tailnet, open MolaCode directly over your private Tailscale IP:

```text
http://100.x.y.z:8002
```

### Nginx Reverse Proxy (Custom Domain + HTTPS)

Make sure WebSocket upgrades and long timeouts are enabled:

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

## 3. Completion Notifications

Configure notifications in **Settings → Notifications** (`config-ts/notify.json`). Tokens are masked in the UI.

| Channel | Required Fields | Where to Obtain |
|---------|----------------|-----------------|
| **PushPlus** | Token | [pushplus.plus](https://www.pushplus.plus/) |
| **Telegram** | Bot Token + Chat ID | [@BotFather](https://t.me/BotFather) + `getUpdates` |
| **ServerChan** | SendKey | [sct.ftqq.com](https://sct.ftqq.com/) |
| **Feishu Bot** | Webhook URL (`https://`) | Feishu Group → Settings → Custom Bot |
| **QQ (Qmsg)** | Key | [qmsg.zendee.cn](https://qmsg.zendee.cn/) |

---

## 4. Alternative Service Managers

### Linux (`systemd`)

Use this only if you are **not** running MolaCode via PM2. Create `/etc/systemd/system/molacode.service`:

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

`KillMode=process` prevents systemd from terminating detached CLI agent subprocesses when restarting the Node.js server.

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now molacode
```

### macOS (`LaunchAgent`)

A template is provided at `deploy/macos/com.webcoding.server.plist`. Replace the placeholder paths (`/absolute/path/to/pnpm`, `/absolute/path/to/node/bin`, `/absolute/path/to/webcoding`) and load it:

```bash
cp deploy/macos/com.webcoding.server.plist ~/Library/LaunchAgents/com.webcoding.server.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.webcoding.server.plist
launchctl kickstart -k gui/$(id -u)/com.webcoding.server
```

### Windows

Run directly from PowerShell or Command Prompt:

```cmd
cd MolaCode
pnpm install
pnpm start
```

You can also double-click `start.bat`. To access from a phone on the same LAN, open `http://<your-lan-ip>:8002` (ensure Windows Firewall allows inbound traffic on port `8002`), or use Cloudflare Tunnel / Tailscale.

---

## 5. Data Directories & Logs

By default, MolaCode stores all runtime files inside the repository root:

```text
config-ts/     # auth.json, model.json, notify.json, projects.json, quick-messages.json, debug-settings.json
sessions-ts/   # Session JSON files, event logs, and temporary attachments (_attachments/)
logs-ts/       # process.log (JSONL lifecycle log) and PM2 logs
```

- Override directories with `CC_WEB_CONFIG_DIR`, `CC_WEB_SESSIONS_DIR`, and `CC_WEB_LOGS_DIR`.
- Session event logs over 8 MB are automatically compacted on startup and every 5 minutes.
- `logs-ts/process.log` rotates at 50 MB and retains rotated logs for 14 days.
- Follow live logs with:

```bash
tail -f logs-ts/process.log
```

---

## 6. Restart & Task Recovery Behavior

- **Detached CLI tasks (e.g., Claude Code)**: PID and output streams are recorded under `sessions-ts/<sessionId>-run/`. On restart, MolaCode reattaches to still-running processes or flushes finished output to the session log.
- **Managed runtime subprocesses (Codex app-server, OpenCode, Antigravity)**: Gracefully shut down when MolaCode exits to prevent orphaned processes. Native session/thread IDs are persisted so your next message resumes the conversation context seamlessly.
- **Interrupted turns**: If a restart occurs while a managed turn is still active, MolaCode preserves streamed output received so far and marks the turn as interrupted. It intentionally does not auto-replay side-effecting turns—simply send a follow-up message in the same session to continue.
- **Best practice**: Wait for active turns to finish before running `pnpm prod` or `pnpm daemon restart`.
