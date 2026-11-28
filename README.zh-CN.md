# MolaCode

**面向本机 CLI 编程 Agent 的轻量级自托管浏览器工作台。**

MolaCode 将你的桌面与手机浏览器连接到本机安装的 **Claude Code**、**Codex**、**OpenCode** 和 **Antigravity** 运行时——完整保留各 Agent 原生的 CLI 工作流、认证与配置，同时提供统一、跨设备同步的 Web 界面。

[![Node.js](https://img.shields.io/badge/Node.js-20+-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Platform](https://img.shields.io/badge/Platform-Linux%20%7C%20macOS%20%7C%20Windows-lightgrey)](#快速开始)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](#许可证)

[English](./README.md) | **简体中文** | [部署指南](./docs/deployment.zh-CN.md) | [更新日志](./CHANGELOG.md)

---

<p align="center">
  <img src="./docs/images/mobile-chat.png" alt="MolaCode 手机端对话（墨绿深色）" width="31%" />
  &nbsp;
  <img src="./docs/images/mobile-sidebar.png" alt="MolaCode 手机端侧边栏（多 Agent 与项目 Git 状态徽标）" width="31%" />
  &nbsp;
  <img src="./docs/images/mobile-quick-messages.png" alt="MolaCode 快捷消息面板（瓷绿亮色）" width="31%" />
</p>
<p align="center">
  <sub>手机端对话（墨绿深色） · 项目侧边栏与 Git 状态徽标 · 分组快捷消息（瓷绿亮色）</sub>
</p>

## 为什么选择 MolaCode？

- **四类原生 Agent 统一工作台** — 在同一个浏览器界面里按项目同时使用 Claude Code、Codex、OpenCode 与 Antigravity，无需在终端之间来回切换。
- **零侵入复用本机配置** — 直接调用本机 CLI 并只读解析原有认证与 Provider 配置，不托管 API Key，也不改写 `~/.codex/config.toml` 或 `~/.config/opencode/opencode.json`。
- **后台持续运行与多端同步** — 关闭浏览器、锁屏或从电脑切到手机，任务仍在本机后台继续执行；所有已登录设备实时有序同步，任务完成后自动推送通知。
- **面向真实开发场景打造** — 内置文件浏览器、带运行中写保护的 Git 面板、运行中追加消息（Steering）、Mermaid 图表缩放、图片附件与大会话 IndexedDB 本地缓存。

## 支持的 Agent

| Agent | 运行时 | 原生会话续接 | 运行中追加 | 思考强度 | 会话级 Provider | 图片输入 | 本地历史导入 |
|-------|--------|:------------:|:----------:|:--------:|:---------------:|:--------:|:------------:|
| **Claude Code** | `claude` CLI | 支持 | — | — | `~/.claude/settings.<id>.json` | 支持 | `~/.claude/projects/` |
| **Codex** | `codex app-server` | 支持 | 支持 | Low / Med / High | `~/.codex/config.toml` | 支持（含原生生图） | `~/.codex/sessions/` |
| **OpenCode** | `opencode` HTTP/SSE | 支持 | 支持 | Low / High / Max\* | `~/.config/opencode/opencode.json` | 支持\*\* | — |
| **Antigravity** | `agy acp` (ACP) | 支持 | 支持 | 原生 `configOptions` | 原生 ACP | 支持 | — |

<sub>\* OpenCode 的 `Max` 档位需在 `opencode.json` 中为对应模型显式声明 `variants.max`。</sub><br/>
<sub>\*\* OpenCode 看图需在 `opencode.json` 中对应模型的 `modalities.input` 包含 `"image"`。</sub>

## 核心能力

### 多 Agent 与会话控制
- **输入区会话工具栏**：按会话独立切换权限模式（`默认` / `Plan` / `YOLO`）、模型（支持全局自定义模型目录）、思考强度和原生 Provider。
- **运行中追加消息（Steering）**：在 Codex、OpenCode 或 Antigravity 执行过程中直接追加后续指令，无需中断当前回合。
- **上下文编辑与管理**：支持对任意历史用户消息执行「截断会话并编辑」，并内置斜杠命令（`/clear`、`/compact`、`/model`、`/mode`、`/cost`、`/help`）。
- **交互式提问与审批**：原生渲染 Agent 提问卡片（`AskUserQuestion` / Codex 交互提问）与 Antigravity 单轮权限审批。

### 工程化工作区
- **按项目分组的侧边栏**：展示项目级 Git 待提交/冲突/待推送徽标，支持项目搜索、排序与置顶、新建/切换/重命名/删除会话，以及导入本机 CLI 历史记录。
- **文件浏览与媒体预览**：内置项目文件面板与 CodeMirror 6 代码查看器，支持聊天内路径一键下载及视频按需 Range 预览。
- **集成 Git 面板**：在界面直接执行 `status`、`diff`、`log`、`add`、`commit`、`branch`、`checkout`；仓库存在运行中任务时自动启用写保护，防止误操作干扰工作区。
- **富文本与图表渲染**：流式 Markdown、单行摘要工具调用分组、自动定位当前/最新回合的消息大纲、Mermaid 图表全屏缩放查看、Codex 原生生图展示，单条消息最多附带 4 张图片（PNG/JPG/WebP/GIF，单张上限 10 MB）。

### 移动端、远程访问与性能
- **移动端适配、深浅主题与快捷消息**：响应式布局、手势侧边栏、MolaCode 墨绿深色/瓷绿亮色一键切换（兼容经典与极简主题），以及支持分组管理、一键立即发送与 JSON 导入导出的**快捷消息**。
- **多种远程访问方式**：内置一键 **Cloudflare Quick Tunnel**（自动安装 `cloudflared`，生成公网 HTTPS 地址与二维码），并支持 **Tailscale** 和 **Nginx** 反向代理。
- **多渠道完成通知**：支持 **PushPlus**、**Telegram**、**Server 酱**、**飞书机器人** 与 **QQ（Qmsg）**。
- **大会话流畅体验**：内存 + IndexedDB 两级本地缓存、尾部窗口首屏加载、按需历史分页与延迟水合渲染。

## 前提条件

- **Node.js 20+** 与 **pnpm**（可通过 `corepack enable` 或 `npm install -g pnpm` 安装）
- 本机至少安装并登录以下任意一款 CLI Agent：

```bash
# 按需安装常用 CLI Agent
npm install -g @anthropic-ai/claude-code   # Claude Code
npm install -g @openai/codex               # Codex
# OpenCode 与 Antigravity 请参考各自官方文档完成本机安装与登录
```

## 快速开始

### 方式一：手动安装（推荐）

适用于 **Linux**、**macOS** 和 **Windows**：

```bash
git clone https://github.com/panyanyany/MolaCode.git
cd MolaCode
pnpm install
pnpm start
```

启动后在浏览器访问 `http://localhost:8002`（可通过 `PORT` 环境变量修改端口）。

> **首次登录密码**：若尚未配置密码，首次启动会自动生成 12 位随机密码并打印到控制台，首次登录后需按提示立即修改。

### 方式二：一键安装脚本

**Linux / macOS：**

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/panyanyany/MolaCode/main/install.sh)
```

**Windows（PowerShell）：**

```powershell
$s = irm https://raw.githubusercontent.com/panyanyany/MolaCode/main/install.ps1; Invoke-Expression $s
```

安装脚本提供交互式菜单，支持安装、启动、更新与卸载。

### 生产常驻运行（PM2）

长期后台运行推荐使用项目内置的 PM2 脚本管理：

```bash
pnpm install --frozen-lockfile
pnpm prod          # 构建前端并启动/重启 PM2 常驻进程
pnpm daemon status # 查看状态（也支持 logs / restart / stop / delete / save）
```

关于 `systemd`、macOS `LaunchAgent`、Nginx 反向代理、Tailscale、Cloudflare Tunnel 与重启任务恢复机制，详见 **[部署指南](./docs/deployment.zh-CN.md)**。

## 配置说明

### 环境变量

如需覆盖默认配置，可复制 `.env.example` 为 `.env`：

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | `8002` | HTTP / WebSocket 服务监听端口 |
| `HOST` | `0.0.0.0` | 服务绑定地址 |
| `CC_WEB_PASSWORD` | 自动生成 | 初始登录密码（首次启动后自动迁移至 `config-ts/auth.json`） |
| `CC_WEB_CONFIG_DIR` | `./config-ts` | 配置文件目录 |
| `CC_WEB_SESSIONS_DIR` | `./sessions-ts` | 会话数据目录 |
| `CC_WEB_LOGS_DIR` | `./logs-ts` | 服务端与进程日志目录 |
| `CLAUDE_PATH` | `claude` | Claude Code CLI 路径 |
| `CODEX_PATH` | `codex` | Codex CLI 路径 |
| `OPENCODE_PATH` | `opencode` | OpenCode CLI 路径 |
| `WEBCODING_AGY_COMMAND` | `agy` | Antigravity CLI 可执行文件路径 |
| `CLOUDFLARED_PATH` | 自动安装路径 | 自定义 `cloudflared` 可执行文件路径 |
| `PUSHPLUS_TOKEN` | — | 可选 PushPlus Token（首次启动后迁移至 `config-ts/notify.json`） |

<sub>注：`CC_WEB_*` 环境变量前缀保留用于兼容历史安装。</sub>

### 原生会话级 Provider

MolaCode 只读复用本机 Agent 配置，不托管也不保存 Provider API Key：

- **Claude Code**：扫描 `~/.claude/settings.<id>.json`（需包含 `env.ANTHROPIC_BASE_URL`），仅将该档案的 `env` 块通过 `--settings` 传递给当前会话子进程，不改写 `~/.claude/settings.json`。
- **Codex**：只读解析 `~/.codex/config.toml` 中的 `[model_providers.*]`，按会话传递 `-c model_provider="..."`，并将对应的 `env_key` 从服务端进程环境透传给子进程。
- **OpenCode**：读取 `~/.config/opencode/opencode.json` 投影 Provider、模型与 `variants` 键名，凭据由 OpenCode 自身凭据库管理。

## 开发与测试

```text
浏览器  ◄── WebSocket / HTTP ──►  server.ts (Node + tsx)  ◄── Process Runner ──►  本机 CLI Agent
```

开发、构建与守护脚本已统一为跨平台 Node/TypeScript 实现（支持 Linux / macOS / Windows）：

| 命令 | 说明 |
|------|------|
| `pnpm dev` | 同时监听前端（`esbuild` + Tailwind）与后端（`server.ts`） |
| `pnpm dev:server` | 仅监听后端开发模式（支持通过 WebSocket 自动刷新 CSS） |
| `pnpm dev:frontend` | 仅监听前端构建（输出 `public/app.next.js` 与 `public/tw.css`） |
| `pnpm build` | 构建前端生产产物 |
| `pnpm lint` | 对 `src/**/*.ts` 执行 ESLint 检查 |
| `pnpm check` | 前端与后端 TypeScript 类型检查 |
| `pnpm test` | 运行单元与集成测试（`node:test`） |
| `pnpm run regression` | 使用 mock CLI 运行隔离回归测试（TS 后端用 `pnpm regression -- --server=ts`） |
| `pnpm test:browser` | 运行 Playwright 真实浏览器端到端回归测试 |

提交 PR 前建议运行完整检查：

```bash
pnpm lint && pnpm check && pnpm test && pnpm build
```

## 安全提示

MolaCode 会以当前操作系统用户权限调用本机 CLI 编程 Agent。在对外网或局域网开放访问前，请注意：

1. 首次登录后务必将自动生成的随机密码修改为强密码。
2. 避免将明文 HTTP 直接暴露到公网，优先使用 **Tailscale**、**Cloudflare Tunnel** 或 **HTTPS 反向代理**。
3. 远程使用时请谨慎评估 **`YOLO`** 权限模式的风险。

## 致谢

MolaCode 演进自早期面向本机 CLI 编程 Agent 的开源浏览器工作台项目（包括 `cc-web` 与 `webcoding`）。

## 许可证

本项目基于 [MIT License](./LICENSE) 开源。
