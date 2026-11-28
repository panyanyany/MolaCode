// @ts-nocheck

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

export function setupGitHandlers(deps) {
  const { wsSend, loadSession, loadProjectsConfig, plog, rootDir } = deps;
  const browseRoots = [
    path.resolve(os.homedir() || process.cwd()),
    path.resolve(rootDir || process.cwd()),
    path.resolve('/var/www'),
  ];
  const conflictCodes = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
  // 项目批量状态查询的短时缓存，避免侧栏频繁刷新时反复拉起大量 git 子进程。
  const PROJECT_GIT_STATUS_CACHE_TTL_MS = 5000;
  const PROJECT_GIT_STATUS_MAX_PROJECTS = 64;
  const PROJECT_GIT_STATUS_MAX_CACHE_ENTRIES = 256;
  const PROJECT_GIT_STATUS_CONCURRENCY = 4;
  const PROJECT_GIT_PROBE_TIMEOUT_MS = 3000;
  const projectGitStatusCache = new Map();

  function isPathInside(targetPath, rootDir) {
    const relative = path.relative(rootDir, targetPath);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  }

  function ensureGitCwdAllowed(targetPath) {
    return browseRoots.some((root) => isPathInside(targetPath, root));
  }

  /** 将路径规范化为真实路径，目录不存在或不可访问时返回空字符串。 */
  function resolveCanonicalPath(rawPath) {
    const trimmed = String(rawPath || '').trim();
    if (!trimmed) return '';
    try {
      return fs.realpathSync(path.resolve(trimmed));
    } catch {
      return '';
    }
  }

  /** 写入有界项目 Git 状态缓存，超过上限时按插入顺序淘汰最旧条目。 */
  function writeProjectGitStatusCache(key, status, checkedAt = Date.now()) {
    if (!key) return;
    if (projectGitStatusCache.has(key)) projectGitStatusCache.delete(key);
    projectGitStatusCache.set(key, { checkedAt, status });
    while (projectGitStatusCache.size > PROJECT_GIT_STATUS_MAX_CACHE_ENTRIES) {
      const oldestKey = projectGitStatusCache.keys().next().value;
      if (oldestKey === undefined) break;
      projectGitStatusCache.delete(oldestKey);
    }
  }

  /** 仅将明确的“非 Git 仓库”判定缓存为 isRepo: false；超时或锁冲突属于临时失败，不得污染缓存。 */
  function isConfirmedNonRepoError(result) {
    if (!result || result.ok) return false;
    if (result.error?.killed || result.error?.code === 'ETIMEDOUT' || result.error?.code === 'ENOENT') {
      return false;
    }
    const text = `${result.stderr || ''}\n${result.stdout || ''}`.toLowerCase();
    return text.includes('not a git repository');
  }

  function execGit(args, cwd, timeoutMs = 15000) {
    return new Promise((resolve) => {
      execFile('git', args, {
        cwd,
        timeout: timeoutMs,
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

  /** 将解析后的 porcelain 状态压缩为侧边栏项目摘要。 */
  function toProjectGitSummary(parsed) {
    return {
      isRepo: true,
      branch: parsed.branch,
      ahead: parsed.ahead,
      behind: parsed.behind,
      clean: parsed.clean,
      total: parsed.summary.total,
      staged: parsed.summary.staged,
      modified: parsed.summary.modified,
      untracked: parsed.summary.untracked,
      conflicted: parsed.summary.conflicted,
    };
  }

  /** 清除指定路径或全部项目的 Git 状态缓存，确保提交/暂存/切分支后立即可见。 */
  function invalidateProjectGitStatusCache(targetPaths = []) {
    const paths = (Array.isArray(targetPaths) ? targetPaths : [targetPaths])
      .map((item) => resolveCanonicalPath(item) || String(item || '').trim())
      .filter(Boolean);
    if (paths.length === 0) {
      projectGitStatusCache.clear();
      return;
    }
    for (const p of paths) {
      projectGitStatusCache.delete(p);
      // 同一仓库下子目录路径也可能被缓存，顺带清理仓库内条目。
      for (const cachedKey of Array.from(projectGitStatusCache.keys())) {
        if (isPathInside(cachedKey, p) || isPathInside(p, cachedKey)) {
          projectGitStatusCache.delete(cachedKey);
        }
      }
    }
  }

  /** 轻量探测单个真实路径的 Git 状态，单次 git status 即可兼得仓库判定与变更计数。 */
  async function probeProjectGitStatusByRealPath(realPath, force = false) {
    if (!realPath || !ensureGitCwdAllowed(realPath)) {
      return { isRepo: false };
    }

    const now = Date.now();
    const cached = projectGitStatusCache.get(realPath);
    if (!force && cached && now - cached.checkedAt < PROJECT_GIT_STATUS_CACHE_TTL_MS) {
      return cached.status;
    }

    const result = await execGit(['status', '--porcelain=1', '--branch'], realPath, PROJECT_GIT_PROBE_TIMEOUT_MS);
    if (result.ok) {
      const status = toProjectGitSummary(parseGitStatusPorcelain(result.stdout));
      writeProjectGitStatusCache(realPath, status);
      return status;
    }
    if (isConfirmedNonRepoError(result)) {
      const status = { isRepo: false };
      writeProjectGitStatusCache(realPath, status);
      return status;
    }
    // 超时或 .git/index.lock 冲突等临时失败：保留上次缓存（若有），不把有效仓库误标成非仓库。
    return cached?.status || { isRepo: false };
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
    let originalRequestedCwd = responseCwd;

    function sendGitResult(success, data = null, error = '') {
      wsSend(ws, {
        type: 'git_result',
        requestId,
        action,
        success: !!success,
        data: success ? data : null,
        error: success ? null : (error || 'Git 操作失败'),
        cwd: responseCwd || null,
        requestedCwd: originalRequestedCwd || null,
      });
    }

    try {
      let requestedCwd = responseCwd;
      if (!requestedCwd && msg?.sessionId) {
        requestedCwd = String(loadSession(msg.sessionId)?.cwd || '').trim();
      }
      originalRequestedCwd = requestedCwd;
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
        if (action === 'status') invalidateProjectGitStatusCache([targetCwd]);
        return sendGitResult(false, null, '当前目录不是 Git 仓库。');
      }
      const rawRepoRoot = String(repoProbe.stdout || '').trim() || targetCwd;
      const repoRoot = resolveCanonicalPath(rawRepoRoot) || rawRepoRoot;
      if (!ensureGitCwdAllowed(repoRoot)) {
        return sendGitResult(false, null, 'Git 仓库根目录不在允许范围内。');
      }

      switch (action) {
        case 'status': {
          const result = await execGit(['status', '--porcelain=1', '--branch'], repoRoot);
          if (!result.ok) return sendGitResult(false, null, formatGitError(result, '读取 Git 状态失败。'));
          const parsed = parseGitStatusPorcelain(result.stdout);
          const summary = toProjectGitSummary(parsed);
          const now = Date.now();
          writeProjectGitStatusCache(targetCwd, summary, now);
          writeProjectGitStatusCache(repoRoot, summary, now);
          return sendGitResult(true, {
            cwd: responseCwd,
            requestedCwd: originalRequestedCwd || responseCwd,
            repoRoot,
            ...parsed,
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
          invalidateProjectGitStatusCache([targetCwd, repoRoot]);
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
          invalidateProjectGitStatusCache([targetCwd, repoRoot]);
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
            invalidateProjectGitStatusCache([targetCwd, repoRoot]);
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
          invalidateProjectGitStatusCache([targetCwd, repoRoot]);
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

  /**
   * 批量读取侧边栏各项目的 Git 状态摘要。
   * 限制最大项目数与并发度，先规范化为真实路径再去重，并在连接断开时提前中止。
   */
  async function handleGetProjectsGitStatus(ws, msg) {
    const requestId = msg?.requestId || null;
    const force = msg?.force === true;
    const isSocketClosed = () => typeof ws?.readyState === 'number' && ws.readyState !== 1;
    try {
      const config = typeof loadProjectsConfig === 'function' ? loadProjectsConfig() : { projects: [] };
      const projectList = Array.isArray(config?.projects)
        ? config.projects.slice(0, PROJECT_GIT_STATUS_MAX_PROJECTS)
        : [];

      const realPathToProjectIds = new Map();
      const statuses = {};
      for (const project of projectList) {
        const id = String(project?.id || '').trim();
        const rawPath = String(project?.path || '').trim();
        if (!id) continue;
        const realPath = rawPath ? resolveCanonicalPath(rawPath) : '';
        if (!realPath || !ensureGitCwdAllowed(realPath)) {
          statuses[id] = { isRepo: false };
          continue;
        }
        const list = realPathToProjectIds.get(realPath) || [];
        list.push(id);
        realPathToProjectIds.set(realPath, list);
      }

      const entries = Array.from(realPathToProjectIds.entries());
      let cursor = 0;
      const workerCount = Math.min(PROJECT_GIT_STATUS_CONCURRENCY, entries.length);
      await Promise.all(Array.from({ length: workerCount }, async () => {
        while (cursor < entries.length) {
          if (isSocketClosed()) return;
          const currentIndex = cursor;
          cursor += 1;
          const [realPath, ids] = entries[currentIndex];
          const summary = await probeProjectGitStatusByRealPath(realPath, force);
          for (const id of ids) {
            statuses[id] = summary;
          }
        }
      }));

      if (isSocketClosed()) return;
      wsSend(ws, {
        type: 'projects_git_status',
        requestId,
        statuses,
      });
    } catch (error) {
      if (typeof plog === 'function') {
        plog('WARN', 'projects_git_status_failed', {
          requestId,
          error: error?.message || String(error),
          stack: error?.stack || null,
        });
      } else {
        console.error('[projects_git_status_failed]', error);
      }
      if (!isSocketClosed()) {
        wsSend(ws, {
          type: 'projects_git_status',
          requestId,
          statuses: {},
        });
      }
    }
  }

  return {
    handleGitCommand,
    handleGetProjectsGitStatus,
  };
}
