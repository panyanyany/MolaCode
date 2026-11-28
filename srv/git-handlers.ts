// @ts-nocheck

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

export function setupGitHandlers(deps) {
  const { wsSend, loadSession, rootDir } = deps;
  const browseRoots = [
    path.resolve(os.homedir() || process.cwd()),
    path.resolve(rootDir || process.cwd()),
    path.resolve('/var/www'),
  ];
  const conflictCodes = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

  function isPathInside(targetPath, rootDir) {
    const relative = path.relative(rootDir, targetPath);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  }

  function ensureGitCwdAllowed(targetPath) {
    return browseRoots.some((root) => isPathInside(targetPath, root));
  }

  function execGit(args, cwd) {
    return new Promise((resolve) => {
      execFile('git', args, {
        cwd,
        timeout: 15000,
        maxBuffer: 4 * 1024 * 1024,
      }, (error, stdout = '', stderr = '') => {
        resolve({
          ok: !error,
          error,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        });
      });
    });
  }

  function formatGitError(result, fallback = 'Git 操作失败') {
    if (result?.error?.code === 'ENOENT') {
      return '找不到 git 命令，请先确认本机已经安装 Git。';
    }
    const merged = [result?.stderr, result?.stdout, result?.error?.message]
      .filter(Boolean)
      .join('\n')
      .trim();
    if (!merged) return fallback;
    return merged
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 3)
      .join(' ');
  }

  function sanitizeGitRelativePath(rawValue, repoRoot) {
    const raw = String(rawValue || '.').trim();
    if (!raw || raw === '.') return '.';
    if (raw.includes('\u0000')) throw new Error('文件路径不合法。');
    if (path.isAbsolute(raw)) throw new Error('文件路径必须是仓库内相对路径。');
    const normalized = path.posix.normalize(raw.replace(/\\/g, '/'));
    if (normalized === '.' || normalized === '') return '.';
    if (normalized === '..' || normalized.startsWith('../')) {
      throw new Error('不允许访问仓库外部路径。');
    }
    if (normalized.startsWith('-')) throw new Error('文件路径不能以 - 开头。');
    const resolved = path.resolve(repoRoot, normalized.split('/').join(path.sep));
    if (!isPathInside(resolved, repoRoot)) throw new Error('文件路径超出仓库范围。');
    return normalized;
  }

  function sanitizeGitBranchName(rawValue) {
    const name = String(rawValue || '').trim();
    if (!name) throw new Error('分支名不能为空。');
    if (name.includes('\u0000') || name.startsWith('-') || /\s/.test(name)) {
      throw new Error('分支名不合法。');
    }
    if (
      name.startsWith('/') ||
      name.endsWith('/') ||
      name.includes('//') ||
      name.includes('..') ||
      name.endsWith('.lock') ||
      name.includes('@{') ||
      name === '@'
    ) {
      throw new Error('分支名不合法。');
    }
    if (!/^[A-Za-z0-9._/-]+$/.test(name)) {
      throw new Error('分支名只允许字母、数字、点、下划线、中划线和斜杠。');
    }
    return name;
  }

  function parseGitStatusPorcelain(rawText) {
    const lines = String(rawText || '').split(/\r?\n/).filter(Boolean);
    const files = [];
    let branch = '';
    let upstream = '';
    let ahead = 0;
    let behind = 0;
    let detached = false;

    for (const line of lines) {
      if (line.startsWith('## ')) {
        const head = line.slice(3).trim();
        if (/^No commits yet on /i.test(head)) {
          branch = head.replace(/^No commits yet on /i, '').trim();
          continue;
        }
        const bracketMatch = head.match(/\[(.+)\]$/);
        const trackingPart = bracketMatch ? bracketMatch[1] : '';
        const refPart = bracketMatch ? head.slice(0, head.lastIndexOf(' [')).trim() : head;
        const refPieces = refPart.split('...');
        branch = refPieces[0] || '';
        upstream = refPieces[1] || '';
        detached = branch.startsWith('HEAD');
        const aheadMatch = trackingPart.match(/ahead (\d+)/);
        const behindMatch = trackingPart.match(/behind (\d+)/);
        ahead = aheadMatch ? parseInt(aheadMatch[1], 10) || 0 : 0;
        behind = behindMatch ? parseInt(behindMatch[1], 10) || 0 : 0;
        continue;
      }

      const x = line[0] || ' ';
      const y = line[1] || ' ';
      const code = `${x}${y}`;
      let filePath = line.slice(3).trim();
      if (filePath.includes(' -> ')) filePath = filePath.split(' -> ').pop().trim();
      const conflicted = conflictCodes.has(code);
      const untracked = code === '??';
      const staged = !conflicted && x !== ' ' && x !== '?';
      const modified = !conflicted && y !== ' ' && y !== '?';

      files.push({
        path: filePath,
        code,
        indexStatus: x,
        worktreeStatus: y,
        staged,
        modified,
        untracked,
        conflicted,
        renamed: x === 'R' || y === 'R',
        added: x === 'A' || y === 'A',
        deleted: x === 'D' || y === 'D',
      });
    }

    return {
      branch: branch || 'HEAD',
      upstream: upstream || '',
      ahead,
      behind,
      detached,
      clean: files.length === 0,
      summary: {
        total: files.length,
        staged: files.filter((file) => file.staged).length,
        modified: files.filter((file) => file.modified).length,
        untracked: files.filter((file) => file.untracked).length,
        conflicted: files.filter((file) => file.conflicted).length,
      },
      files,
    };
  }

  function parseGitLog(rawText) {
    return String(rawText || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const firstSpace = line.indexOf(' ');
        if (firstSpace < 0) return { hash: line, subject: '' };
        return {
          hash: line.slice(0, firstSpace),
          subject: line.slice(firstSpace + 1),
        };
      });
  }

  function parseGitBranchList(rawText) {
    const branches = [];
    let current = '';
    for (const rawLine of String(rawText || '').split(/\r?\n/)) {
      if (!rawLine.trim()) continue;
      const isCurrent = rawLine.startsWith('*');
      const name = rawLine.slice(2).trim();
      if (!name) continue;
      branches.push({ name, current: isCurrent });
      if (isCurrent) current = name;
    }
    return { current, branches };
  }

  async function handleGitCommand(ws, msg) {
    const action = String(msg?.action || '').trim();
    const requestId = msg?.requestId || null;
    let responseCwd = typeof msg?.cwd === 'string' ? String(msg.cwd).trim() : '';

    function sendGitResult(success, data = null, error = '') {
      wsSend(ws, {
        type: 'git_result',
        requestId,
        action,
        success: !!success,
        data: success ? data : null,
        error: success ? null : (error || 'Git 操作失败'),
        cwd: responseCwd || null,
      });
    }

    try {
      let requestedCwd = responseCwd;
      if (!requestedCwd && msg?.sessionId) {
        requestedCwd = String(loadSession(msg.sessionId)?.cwd || '').trim();
      }
      if (!requestedCwd) {
        return sendGitResult(false, null, '缺少工作目录，无法执行 Git 操作。');
      }

      let targetCwd;
      try {
        targetCwd = fs.realpathSync(path.resolve(requestedCwd));
        responseCwd = targetCwd;
      } catch {
        return sendGitResult(false, null, '工作目录不存在或无法访问。');
      }

      if (!ensureGitCwdAllowed(targetCwd)) {
        return sendGitResult(false, null, '工作目录不在允许范围内。');
      }

      const repoProbe = await execGit(['rev-parse', '--show-toplevel'], targetCwd);
      if (!repoProbe.ok) {
        return sendGitResult(false, null, '当前目录不是 Git 仓库。');
      }
      const repoRoot = String(repoProbe.stdout || '').trim() || targetCwd;
      if (!ensureGitCwdAllowed(repoRoot)) {
        return sendGitResult(false, null, 'Git 仓库根目录不在允许范围内。');
      }

      switch (action) {
        case 'status': {
          const result = await execGit(['status', '--porcelain=1', '--branch'], repoRoot);
          if (!result.ok) return sendGitResult(false, null, formatGitError(result, '读取 Git 状态失败。'));
          return sendGitResult(true, {
            cwd: responseCwd,
            repoRoot,
            ...parseGitStatusPorcelain(result.stdout),
          });
        }
        case 'log': {
          const headCheck = await execGit(['rev-parse', '--verify', '--quiet', 'HEAD'], repoRoot);
          if (!headCheck.ok) {
            return sendGitResult(true, {
              cwd: responseCwd,
              repoRoot,
              entries: [],
            });
          }
          const result = await execGit(['log', '--no-color', '--oneline', '-20'], repoRoot);
          if (!result.ok) {
            return sendGitResult(false, null, formatGitError(result, '读取 Git 历史失败。'));
          }
          return sendGitResult(true, {
            cwd: responseCwd,
            repoRoot,
            entries: parseGitLog(result.stdout),
          });
        }
        case 'diff': {
          const staged = msg?.staged === true || msg?.staged === '1' || msg?.staged === 1;
          const file = msg?.file ? sanitizeGitRelativePath(msg.file, repoRoot) : '';
          const args = ['diff', '--no-color'];
          if (staged) args.push('--staged');
          if (file) args.push('--', file);
          const result = await execGit(args, repoRoot);
          if (!result.ok) return sendGitResult(false, null, formatGitError(result, '读取 Git diff 失败。'));
          return sendGitResult(true, {
            cwd: responseCwd,
            repoRoot,
            staged,
            file: file || '',
            diff: result.stdout || '',
          });
        }
        case 'add': {
          const file = sanitizeGitRelativePath(msg?.file || '.', repoRoot);
          const result = await execGit(['add', '--', file], repoRoot);
          if (!result.ok) return sendGitResult(false, null, formatGitError(result, '暂存文件失败。'));
          return sendGitResult(true, {
            cwd: responseCwd,
            repoRoot,
            file,
            output: (result.stdout || result.stderr || '').trim(),
          });
        }
        case 'commit': {
          const message = String(msg?.message || '').trim();
          if (!message) return sendGitResult(false, null, '提交说明不能为空。');
          const result = await execGit(['commit', '-m', message], repoRoot);
          if (!result.ok) return sendGitResult(false, null, formatGitError(result, 'Git 提交失败。'));
          return sendGitResult(true, {
            cwd: responseCwd,
            repoRoot,
            message,
            output: (result.stdout || result.stderr || '').trim(),
          });
        }
        case 'branch': {
          const name = String(msg?.name || '').trim();
          if (name) {
            const safeName = sanitizeGitBranchName(name);
            const result = await execGit(['branch', safeName], repoRoot);
            if (!result.ok) return sendGitResult(false, null, formatGitError(result, '创建分支失败。'));
            return sendGitResult(true, {
              cwd: responseCwd,
              repoRoot,
              created: true,
              branch: safeName,
              output: (result.stdout || result.stderr || '').trim(),
            });
          }
          const result = await execGit(['branch', '--list', '--no-color'], repoRoot);
          if (!result.ok) return sendGitResult(false, null, formatGitError(result, '读取分支列表失败。'));
          return sendGitResult(true, {
            cwd: responseCwd,
            repoRoot,
            ...parseGitBranchList(result.stdout),
          });
        }
        case 'checkout': {
          const branch = sanitizeGitBranchName(msg?.branch || '');
          const result = await execGit(['checkout', branch], repoRoot);
          if (!result.ok) return sendGitResult(false, null, formatGitError(result, '切换分支失败。'));
          return sendGitResult(true, {
            cwd: responseCwd,
            repoRoot,
            branch,
            output: (result.stdout || result.stderr || '').trim(),
          });
        }
        default:
          return sendGitResult(false, null, `不支持的 Git 操作：${action || 'unknown'}`);
      }
    } catch (error) {
      return sendGitResult(false, null, error?.message || 'Git 操作失败。');
    }
  }

  return {
    handleGitCommand,
  };
}
