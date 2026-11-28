# MolaCode

**A lightweight, self-hosted web workspace for your local CLI coding agents.**

MolaCode connects your desktop and mobile browsers to locally installed **Claude Code**, **Codex**, **OpenCode**, and **Antigravity** runtimes—keeping each agent's native CLI workflow, authentication, and configuration intact while giving you a unified, multi-device web UI.

[![Node.js](https://img.shields.io/badge/Node.js-20+-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Platform](https://img.shields.io/badge/Platform-Linux%20%7C%20macOS%20%7C%20Windows-lightgrey)](#quick-start)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](#license)

**English** | [简体中文](./README.zh-CN.md) | [Deployment Guide](./docs/deployment.md) | [Changelog](./CHANGELOG.md)

---

<p align="center">
  <img src="./docs/images/mobile-chat.png" alt="MolaCode Mobile Chat (Dark Theme)" width="31%" />
  &nbsp;
  <img src="./docs/images/mobile-sidebar.png" alt="MolaCode Mobile Sidebar with Multi-Agent & Project Git Badges" width="31%" />
  &nbsp;
  <img src="./docs/images/mobile-quick-messages.png" alt="MolaCode Quick Messages Panel (Light Theme)" width="31%" />
</p>
<p align="center">
  <sub>Mobile Chat (Dark) · Project Sidebar with Git Status Badges · Grouped Quick Messages (Light)</sub>
</p>

## Why MolaCode?

- **One Web UI for Four Native Agents** — Run Claude Code, Codex, OpenCode, and Antigravity side by side across projects, without switching terminals.
- **Zero Lock-In, Native Configs Only** — MolaCode runs your local CLI binaries and reads your existing auth and provider configs read-only. It never hosts your API keys or rewrites `~/.codex/config.toml` or `~/.config/opencode/opencode.json`.
- **Background Execution & Cross-Device Sync** — Close your browser or switch from laptop to phone mid-task. Sessions keep running on your machine, stream ordered updates across all open devices, and notify you on completion.
- **Built for Real Coding Sessions** — Integrated file browser, Git panel with write-lock protection during active turns, mid-turn message steering, Mermaid diagrams, image attachments, and IndexedDB caching for long histories.

## Supported Agents

| Agent | Runtime | Session Resume | Mid-Turn Steering | Reasoning Effort | Session Provider | Image Input | Local History Import |
|-------|---------|:--------------:|:-----------------:|:----------------:|:----------------:|:-----------:|:--------------------:|
| **Claude Code** | `claude` CLI | Yes | — | — | `~/.claude/settings.<id>.json` | Yes | `~/.claude/projects/` |
| **Codex** | `codex app-server` | Yes | Yes | Low / Med / High | `~/.codex/config.toml` | Yes (+ Image Gen) | `~/.codex/sessions/` |
| **OpenCode** | `opencode` HTTP/SSE | Yes | Yes | Low / High / Max\* | `~/.config/opencode/opencode.json` | Yes\*\* | — |
| **Antigravity** | `agy acp` (ACP) | Yes | Yes | Native `configOptions` | Native ACP | Yes | — |

<sub>\* OpenCode `Max` effort requires `variants.max` declared for the model in `opencode.json`.</sub><br/>
<sub>\*\* OpenCode image input requires `"image"` in the model's `modalities.input` in `opencode.json`.</sub>

## Features

### Multi-Agent & Session Controls
- **Per-Session Toolbar**: Switch permission mode (`Default` / `Plan` / `YOLO`), model (including a global custom model catalog), reasoning effort, and native provider per session directly from the composer toolbar.
- **Mid-Turn Steering**: Send follow-up instructions while Codex, OpenCode, or Antigravity is actively executing a turn.
- **Context Editing & Recovery**: Truncate and edit any previous user message to branch the conversation, or use slash commands (`/clear`, `/compact`, `/model`, `/mode`, `/cost`, `/help`).
- **Interactive Prompts**: Native UI cards for agent clarifying questions (`AskUserQuestion` / Codex user input) and Antigravity per-turn permission approvals.

### Engineering Workspace
- **Project-Grouped Sidebar**: Organize sessions by working directory with live per-project Git status badges (uncommitted, conflicted, ahead counts), project search, pin/sort controls, session rename/delete, and local CLI history import.
- **File Browser & Media Preview**: Browse project files, inspect code with CodeMirror 6, download paths mentioned in chat, and stream video previews via HTTP Range requests.
- **Integrated Git Panel**: Run `status`, `diff`, `log`, `add`, `commit`, `branch`, and `checkout` from the sidebar—automatically write-protected while an agent turn is running in that repository.
- **Rich Output Rendering**: Streaming Markdown, collapsible tool-call groups with single-line summaries, message outline auto-focused to your current turn, Mermaid diagrams with fullscreen pan/zoom, Codex generated images, and up to 4 image attachments per message (PNG/JPG/WebP/GIF, 10 MB each).

### Mobile, Remote Access & Performance
- **Mobile-First PWA & Themes**: Responsive layout, swipeable sidebar, MolaCode Dark & Light themes with one-click topbar toggle (plus Classic and Minimal themes), and **Quick Messages** (custom prompt groups, optional one-tap instant send, and JSON import/export).
- **Remote Access**: One-click **Cloudflare Quick Tunnel** (auto-downloads `cloudflared` and shows an HTTPS URL + QR code), plus **Tailscale** and **Nginx** reverse-proxy support.
- **Completion Notifications**: Push alerts to **PushPlus**, **Telegram**, **ServerChan**, **Feishu Bot**, or **QQ (Qmsg)** when background tasks finish.
- **Fast Large Sessions**: Two-level local cache (in-memory + IndexedDB), tail-window initial load, on-demand history pagination, and deferred DOM hydration.

## Prerequisites

- **Node.js 20+** and **pnpm** (`corepack enable` or `npm install -g pnpm`)
- At least one local CLI agent installed and authenticated on your machine:

```bash
# Install the agents you use
npm install -g @anthropic-ai/claude-code   # Claude Code
npm install -g @openai/codex               # Codex
# OpenCode & Antigravity: follow their respective installation guides
```

## Quick Start

### Option 1: Manual Install (Recommended)

Works on **Linux**, **macOS**, and **Windows**:

```bash
git clone https://github.com/panyanyany/MolaCode.git
cd MolaCode
pnpm install
pnpm start
```

Open `http://localhost:8002` in your browser (override the port with `PORT`).

> **First-time login**: If no password is configured yet, MolaCode generates a random 12-character password and prints it to the console. You will be prompted to change it on first login.

### Option 2: One-Line Installer

**Linux / macOS:**

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/panyanyany/MolaCode/main/install.sh)
```

**Windows (PowerShell):**

```powershell
$s = irm https://raw.githubusercontent.com/panyanyany/MolaCode/main/install.ps1; Invoke-Expression $s
```

The installer provides an interactive menu to install, start, update, or uninstall MolaCode.

### Production Daemon (PM2)

For always-on usage, run MolaCode under PM2 (bundled in devDependencies):

```bash
pnpm install --frozen-lockfile
pnpm prod          # Build frontend & start/restart PM2 daemon
pnpm daemon status # Check status (also: logs, restart, stop, delete, save)
```

For `systemd`, macOS `LaunchAgent`, Nginx reverse proxy, Tailscale, Cloudflare Tunnel, and restart recovery details, see the **[Deployment Guide](./docs/deployment.md)**.

## Configuration

### Environment Variables

Copy `.env.example` to `.env` if you want to override defaults:

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `8002` | HTTP / WebSocket server port |
| `HOST` | `0.0.0.0` | Bind address |
| `CC_WEB_PASSWORD` | Auto-generated | Initial login password (migrated into `config-ts/auth.json` on first run) |
| `CC_WEB_CONFIG_DIR` | `./config-ts` | Configuration directory |
| `CC_WEB_SESSIONS_DIR` | `./sessions-ts` | Session storage directory |
| `CC_WEB_LOGS_DIR` | `./logs-ts` | Server and process logs directory |
| `CLAUDE_PATH` | `claude` | Path to Claude Code CLI |
| `CODEX_PATH` | `codex` | Path to Codex CLI |
| `OPENCODE_PATH` | `opencode` | Path to OpenCode CLI |
| `WEBCODING_AGY_COMMAND` | `agy` | Path to Antigravity CLI executable |
| `CLOUDFLARED_PATH` | Auto-installed | Custom `cloudflared` binary path |
| `PUSHPLUS_TOKEN` | — | Optional PushPlus token (migrated into `config-ts/notify.json`) |

<sub>Note: `CC_WEB_*` environment variable prefixes are retained for backward compatibility.</sub>

### Native Per-Session Providers

MolaCode reads your local agent configurations without managing or storing provider API keys:

- **Claude Code**: Scans `~/.claude/settings.<id>.json` files containing `env.ANTHROPIC_BASE_URL` and passes only the `env` block via `--settings` for that session (leaving `~/.claude/settings.json` untouched).
- **Codex**: Reads `[model_providers.*]` from `~/.codex/config.toml` and passes `-c model_provider="..."` per session. Any referenced `env_key` is forwarded from the server process environment.
- **OpenCode**: Projects providers, models, and `variants` keys from `~/.config/opencode/opencode.json` (credentials stay in OpenCode's own auth store).

## Development

```text
Browser  ◄── WebSocket / HTTP ──►  server.ts (Node + tsx)  ◄── Process Runner ──►  Local CLI Agents
```

All dev, build, and daemon scripts are cross-platform Node/TypeScript scripts (Linux, macOS, Windows):

| Command | Description |
|---------|-------------|
| `pnpm dev` | Watch frontend (`esbuild` + Tailwind) and backend (`server.ts`) together |
| `pnpm dev:server` | Watch backend only (with CSS hot-reload via WebSocket) |
| `pnpm dev:frontend` | Watch frontend bundle (`public/app.next.js` + `public/tw.css`) |
| `pnpm build` | Production build of frontend assets |
| `pnpm lint` | Run ESLint on `src/**/*.ts` |
| `pnpm check` | TypeScript typecheck for frontend and backend |
| `pnpm test` | Run unit & integration tests (`node:test`) |
| `pnpm run regression` | Run isolated regression suite with mock CLIs (`pnpm regression -- --server=ts` for TS server) |
| `pnpm test:browser` | Run Playwright end-to-end browser regression tests |

Before opening a PR, please run:

```bash
pnpm lint && pnpm check && pnpm test && pnpm build
```

## Security Notice

MolaCode executes local CLI coding agents under your OS user account. Before exposing it outside `localhost`:

1. Always replace the auto-generated initial password with a strong password.
2. Avoid exposing plain HTTP directly to the public internet—prefer **Tailscale**, **Cloudflare Tunnel**, or an **HTTPS reverse proxy**.
3. Use **`YOLO`** permission mode with care, especially when accessing your workspace remotely.

## Acknowledgments

MolaCode evolved from earlier open-source browser workspaces for local CLI coding agents, including `cc-web` and `webcoding`.

## License

Released under the [MIT License](./LICENSE).
