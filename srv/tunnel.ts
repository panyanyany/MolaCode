// @ts-nocheck

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

export function setupTunnel(deps) {
  const { configDir, port, wsSend } = deps;
  const isWin = process.platform === 'win32';
  const tunnelStatePath = path.join(configDir, 'cloudflared-state.json');
  const tunnelScriptPath = path.join(configDir, '..', 'lib', 'cf-tunnel.js');
  const tunnelStartTimeoutMs = 20000;

  function isProcessRunning(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  function killProcess(pid, force = false) {
    try {
      process.kill(pid, force ? 'SIGKILL' : 'SIGTERM');
      return true;
    } catch {
      return false;
    }
  }

  function sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  }

  function clearTunnelState() {
    try { fs.unlinkSync(tunnelStatePath); } catch {}
  }

  function normalizeTunnelState(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const pid = Number.parseInt(String(raw.pid ?? ''), 10);
    const managerPid = Number.parseInt(String(raw.managerPid ?? ''), 10);
    const valuePort = Number.parseInt(String(raw.port ?? ''), 10);
    const url = String(raw.url || '').trim();
    const startedAt = String(raw.startedAt || '').trim();
    const error = String(raw.error || '').trim();
    return {
      pid: Number.isInteger(pid) && pid > 0 ? pid : null,
      managerPid: Number.isInteger(managerPid) && managerPid > 0 ? managerPid : null,
      port: Number.isInteger(valuePort) && valuePort > 0 ? valuePort : null,
      url: url || null,
      startedAt: startedAt || null,
      error: error || '',
    };
  }

  function readTunnelState() {
    try {
      if (!fs.existsSync(tunnelStatePath)) return null;
      return normalizeTunnelState(JSON.parse(fs.readFileSync(tunnelStatePath, 'utf8')));
    } catch {
      clearTunnelState();
      return null;
    }
  }

  function isTunnelStateLive(state) {
    return !!(
      state?.managerPid
      && state?.pid
      && state?.port
      && isProcessRunning(state.managerPid)
      && isProcessRunning(state.pid)
    );
  }

  function getCloudflaredLocalPath() {
    return path.join(configDir, `cloudflared${isWin ? '.exe' : ''}`);
  }

  function getCloudflaredBin() {
    const local = getCloudflaredLocalPath();
    if (fs.existsSync(local)) return local;
    const fromEnv = String(process.env.CLOUDFLARED_PATH || '').trim();
    if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
    try {
      execFileSync(isWin ? 'where' : 'which', ['cloudflared'], { stdio: 'ignore' });
      return 'cloudflared';
    } catch {
      return null;
    }
  }

  function getTunnelStatus() {
    const bin = getCloudflaredBin();
    const installed = !!bin;
    const state = readTunnelState();
    if (!state || !isTunnelStateLive(state)) {
      if (state) clearTunnelState();
      return { running: false, url: null, installed };
    }
    return { running: true, url: state.url || null, installed, pid: state.pid || null, managerPid: state.managerPid || null };
  }

  function sendInstallProgress(ws, payload) {
    wsSend(ws, { type: 'tunnel_install_progress', ...payload });
  }

  function extractCloudflaredFromTgz(ws, tgzPath, destPath) {
    sendInstallProgress(ws, { message: '解压中...' });
    const tmpDir = `${tgzPath}_extract`;
    fs.mkdirSync(tmpDir, { recursive: true });
    const tar = spawn('tar', ['-xzf', tgzPath, '-C', tmpDir], { stdio: 'ignore' });
    tar.on('close', (code) => {
      try { fs.unlinkSync(tgzPath); } catch {}
      if (code !== 0) {
        sendInstallProgress(ws, { done: true, error: `解压失败 (exit ${code})` });
        return;
      }
      let binSrc = null;
      try {
        const files = fs.readdirSync(tmpDir);
        const found = files.find((file) => file === 'cloudflared' || file.startsWith('cloudflared'));
        if (found) binSrc = path.join(tmpDir, found);
      } catch {}
      if (!binSrc) {
        sendInstallProgress(ws, { done: true, error: '解压后未找到 cloudflared 二进制' });
        return;
      }
      try {
        fs.copyFileSync(binSrc, destPath);
        fs.chmodSync(destPath, 0o755);
        fs.rmSync(tmpDir, { recursive: true, force: true });
        sendInstallProgress(ws, { done: true, message: '安装完成！' });
        wsSend(ws, { type: 'tunnel_status', ...getTunnelStatus() });
      } catch (error) {
        sendInstallProgress(ws, { done: true, error: `安装失败: ${error.message || String(error)}` });
      }
    });
    tar.on('error', (error) => {
      sendInstallProgress(ws, { done: true, error: `tar 命令失败: ${error.message || String(error)}` });
    });
  }

  function downloadCloudflaredAsset(ws, downloadUrl, assetName) {
    const destPath = getCloudflaredLocalPath();
    const tmpPath = `${destPath}.tmp`;
    const isTgz = assetName.endsWith('.tgz');

    function doDownload(url, redirects) {
      if (redirects > 5) {
        sendInstallProgress(ws, { done: true, error: '重定向过多' });
        return;
      }
      const parsed = new URL(url);
      const mod = parsed.protocol === 'https:' ? https : http;
      mod.get(url, { headers: { 'User-Agent': 'webcoding-cloudflared-installer' } }, (res) => {
        if ([301, 302, 307, 308].includes(res.statusCode || 0)) {
          const location = String(res.headers.location || '').trim();
          res.resume();
          if (!location) {
            sendInstallProgress(ws, { done: true, error: '下载重定向缺少 location' });
            return;
          }
          doDownload(location, redirects + 1);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          sendInstallProgress(ws, { done: true, error: `下载失败 HTTP ${res.statusCode}` });
          return;
        }
        const total = Number.parseInt(String(res.headers['content-length'] || '0'), 10);
        let received = 0;
        let lastPct = 0;
        const fileStream = fs.createWriteStream(tmpPath);
        res.on('data', (chunk) => {
          received += chunk.length;
          if (total > 0) {
            const pct = Math.floor(received / total * 100);
            if (pct >= lastPct + 10) {
              lastPct = pct;
              sendInstallProgress(ws, { message: `下载中 ${pct}%...` });
            }
          }
        });
        res.pipe(fileStream);
        fileStream.on('finish', () => {
          fileStream.close(() => {
            if (isTgz) {
              extractCloudflaredFromTgz(ws, tmpPath, destPath);
              return;
            }
            try {
              fs.renameSync(tmpPath, destPath);
              if (!isWin) fs.chmodSync(destPath, 0o755);
              sendInstallProgress(ws, { done: true, message: '安装完成！' });
              wsSend(ws, { type: 'tunnel_status', ...getTunnelStatus() });
            } catch (error) {
              sendInstallProgress(ws, { done: true, error: `保存失败: ${error.message || String(error)}` });
            }
          });
        });
        fileStream.on('error', (error) => {
          sendInstallProgress(ws, { done: true, error: `写入失败: ${error.message || String(error)}` });
        });
      }).on('error', (error) => {
        sendInstallProgress(ws, { done: true, error: `下载失败: ${error.message || String(error)}` });
      });
    }

    doDownload(downloadUrl, 0);
  }

  function handleInstallCloudflared(ws) {
    const platform = process.platform;
    const arch = process.arch;
    let assetName = '';
    if (platform === 'darwin') {
      assetName = arch === 'arm64' ? 'cloudflared-darwin-arm64.tgz' : 'cloudflared-darwin-amd64.tgz';
    } else if (platform === 'linux') {
      if (arch === 'arm64') assetName = 'cloudflared-linux-arm64';
      else if (arch === 'arm') assetName = 'cloudflared-linux-arm';
      else assetName = 'cloudflared-linux-amd64';
    } else if (platform === 'win32') {
      assetName = arch === 'arm64' ? 'cloudflared-windows-arm64.exe' : 'cloudflared-windows-amd64.exe';
    } else {
      sendInstallProgress(ws, { done: true, error: `不支持的平台: ${platform}` });
      return;
    }

    sendInstallProgress(ws, { message: '正在查询最新版本...' });
    const apiReq = https.request({
      hostname: 'api.github.com',
      path: '/repos/cloudflare/cloudflared/releases/latest',
      headers: { 'User-Agent': 'webcoding-cloudflared-installer' },
      timeout: 10000,
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        let releaseData = null;
        try {
          releaseData = JSON.parse(body);
        } catch {
          sendInstallProgress(ws, { done: true, error: '解析 GitHub API 响应失败' });
          return;
        }
        const asset = (releaseData.assets || []).find((item) => item.name === assetName);
        if (!asset?.browser_download_url) {
          sendInstallProgress(ws, { done: true, error: `未找到资产: ${assetName}` });
          return;
        }
        sendInstallProgress(ws, { message: `下载 ${assetName} (${Math.round((asset.size || 0) / 1024 / 1024 * 10) / 10} MB)...` });
        downloadCloudflaredAsset(ws, asset.browser_download_url, assetName);
      });
    });
    apiReq.on('error', (error) => {
      sendInstallProgress(ws, { done: true, error: `网络错误: ${error.message || String(error)}` });
    });
    apiReq.on('timeout', () => {
      apiReq.destroy();
      sendInstallProgress(ws, { done: true, error: '请求超时' });
    });
    apiReq.end();
  }

  function handleTunnelStart(ws) {
    const bin = getCloudflaredBin();
    if (!bin) {
      wsSend(ws, { type: 'tunnel_status', ...getTunnelStatus(), error: 'cloudflared 未安装' });
      return;
    }
    const existing = readTunnelState();
    if (existing) {
      if (isTunnelStateLive(existing)) {
        wsSend(ws, { type: 'tunnel_status', ...getTunnelStatus() });
        return;
      }
      clearTunnelState();
    }
    const child = spawn(process.execPath, [tunnelScriptPath], {
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        CF_TUNNEL_STATE_PATH: tunnelStatePath,
        CF_TUNNEL_PORT: String(port),
        CF_TUNNEL_BIN: bin,
      },
    });
    child.unref();
    const deadline = Date.now() + tunnelStartTimeoutMs;
    while (Date.now() < deadline) {
      const state = readTunnelState();
      if (isTunnelStateLive(state) && state.url) {
        wsSend(ws, { type: 'tunnel_status', ...getTunnelStatus() });
        return;
      }
      sleepSync(200);
    }
    wsSend(ws, { type: 'tunnel_status', ...getTunnelStatus() });
  }

  function handleTunnelStop(ws) {
    const state = readTunnelState();
    const live = isTunnelStateLive(state);
    if (live && state.managerPid) killProcess(state.managerPid, true);
    if (live && state.pid && state.pid !== state.managerPid) killProcess(state.pid, true);
    clearTunnelState();
    wsSend(ws, { type: 'tunnel_status', running: false, url: null, installed: !!getCloudflaredBin() });
  }

  function handleGetTunnelStatus(ws) {
    wsSend(ws, { type: 'tunnel_status', ...getTunnelStatus() });
  }

  return {
    handleGetTunnelStatus,
    handleInstallCloudflared,
    handleTunnelStart,
    handleTunnelStop,
  };
}
