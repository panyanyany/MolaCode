// @ts-nocheck

import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';

export function setupUpdate(deps) {
  const { rootDir, wsSend } = deps;

  function readLocalVersion() {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
      if (pkg?.version) return String(pkg.version);
    } catch {}
    try {
      const changelog = fs.readFileSync(path.join(rootDir, 'CHANGELOG.md'), 'utf8');
      const match = changelog.match(/##\s*v([\d.]+)/) || changelog.match(/\*\*v([\d.]+)\*\*/);
      if (match?.[1]) return String(match[1]);
    } catch {}
    return 'unknown';
  }

  function handleCheckUpdate(ws) {
    const localVersion = readLocalVersion();
    const req = https.request({
      hostname: 'raw.githubusercontent.com',
      path: '/HsMirage/webcoding/main/CHANGELOG.md',
      headers: { 'User-Agent': 'webcoding-update-check' },
      timeout: 10000,
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          wsSend(ws, { type: 'update_info', localVersion, error: `HTTP ${res.statusCode}` });
          return;
        }
        const match = body.match(/##\s*v([\d.]+)/) || body.match(/\*\*v([\d.]+)\*\*/);
        const latestVersion = match?.[1] ? String(match[1]) : '';
        if (!latestVersion) {
          wsSend(ws, { type: 'update_info', localVersion, error: '无法解析远端版本号' });
          return;
        }
        wsSend(ws, {
          type: 'update_info',
          localVersion,
          latestVersion,
          hasUpdate: latestVersion !== localVersion,
          releaseUrl: 'https://github.com/HsMirage/webcoding',
        });
      });
    });
    req.on('error', (error) => {
      wsSend(ws, { type: 'update_info', localVersion, error: `网络请求失败: ${error.message || String(error)}` });
    });
    req.on('timeout', () => {
      req.destroy();
      wsSend(ws, { type: 'update_info', localVersion, error: '请求超时' });
    });
    req.end();
  }

  return {
    handleCheckUpdate,
  };
}
