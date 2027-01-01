// @ts-nocheck

import { QueryClient, isCancelledError } from '@tanstack/query-core';
import fastq from 'fastq';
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
  // 所有连接共用工作树查询与进程预算。短时缓存只保留摘要，不保留文件列表。
  const queries = new QueryClient({ defaultOptions: { queries: { gcTime: 5000 } } });
  const concurrency = 4;
  const queue = fastq.promise(async (job) => job(), concurrency);
  let revision = 0;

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

  /** 真实路径下最近的 .git 文件或目录标识独立工作树，不能按父目录前缀合并嵌套仓库。 */
  function workspaceOf(dir) {
    for (let root = dir; ensureGitCwdAllowed(root); root = path.dirname(root)) {
      if (fs.existsSync(path.join(root, '.git'))) return root;
      if (path.dirname(root) === root) break;
    }
    return dir;
  }

  /** 详情与摘要统一按真实工作树归组，空键代表不可探测路径。 */
  function projectWorkspaces() {
    const config = loadProjectsConfig?.();
    const groups = new Map();
    const paths = Object.create(null);
    for (const { id, path: dir } of Array.isArray(config?.projects) ? config.projects : []) {
      if (!id) continue;
      paths[id] = dir;
      const real = resolveCanonicalPath(dir);
      const root = real && ensureGitCwdAllowed(real) ? workspaceOf(real) : '';
      if (!groups.has(root)) groups.set(root, []);
      groups.get(root).push(id);
    }
    return { groups, paths };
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

  /** 写操作使旧查询退出缓存，后续读取不会复用操作前的在途结果。 */
  function invalidateProjectGitStatusCache(paths) {
    for (const root of paths) queries.removeQueries({ queryKey: [root], exact: true });
  }

  /** 强制刷新优先排队。普通请求共享在途查询，短暂失败只重试一次，不发布假清洁状态。 */
  async function readSummary(root, force, priority) {
    const queryKey = [root];
    // 强刷必须越过事件前的读取，同时让其他连接完成原来的等待。
    if (force) {
      const pending = queries.getQueryCache().find({ queryKey })?.promise;
      if (pending) await pending.catch(() => {});
    }
    const version = ++revision;
    try {
      return await queries.fetchQuery({
        queryKey, staleTime: force ? 0 : PROJECT_GIT_STATUS_CACHE_TTL_MS, gcTime: 5000,
        networkMode: 'always', retry: 1, retryDelay: 300,
        queryFn: ({ signal }) => {
          const read = async () => {
            signal.throwIfAborted();
            const result = await execGit(['status', '--porcelain=1', '--branch'], root, 3000);
            if (!result.ok && !isConfirmedNonRepoError(result)) throw new Error('Git 状态暂不可用', { cause: result.error });
            const status = result.ok ? toProjectGitSummary(parseGitStatusPorcelain(result.stdout)) : { isRepo: false };
            return { status, version };
          };
          return priority ? queue.unshift(read) : queue.push(read);
        },
      });
    } catch (error) {
      if (!isCancelledError(error)) plog?.('WARN', 'git_summary_failed', {
        root, code: error.cause?.code, reason: String(error.cause?.message || error.message).slice(0, 240),
      });
      return null;
    }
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
    const version = action === 'status' ? ++revision : undefined;
    let responseCwd = typeof msg?.cwd === 'string' ? String(msg.cwd).trim() : '';
    let originalRequestedCwd = responseCwd;

    let projectPaths;
    function sendGitResult(success, data = null, error = '') {
      wsSend(ws, {
        type: 'git_result',
        version, projectPaths,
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
        if (!isConfirmedNonRepoError(repoProbe)) return sendGitResult(false, null, formatGitError(repoProbe, 'Git 状态暂不可用'));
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
          const result = await queue.unshift(() => execGit(['status', '--porcelain=1', '--branch'], repoRoot));
          if (!result.ok) return sendGitResult(false, null, formatGitError(result, '读取 Git 状态失败。'));
          const parsed = parseGitStatusPorcelain(result.stdout);
          // 详情不依赖项目配置可用性。已有更新查询时保留其结果。
          try {
            const { groups, paths } = projectWorkspaces();
            projectPaths = Object.fromEntries((groups.get(repoRoot) || []).map(id => [id, paths[id]]));
          } catch (error) {
            plog?.('WARN', 'git_detail_projects_failed', { error: error.message });
          }
          const state = queries.getQueryState([repoRoot]);
          if (state?.fetchStatus !== 'fetching' && !(state?.data?.version > version)) {
            queries.setQueryData([repoRoot], { status: toProjectGitSummary(parsed), version });
          }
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
   * 限制并发度，先规范化为真实路径再去重，并在连接断开时提前中止。
   */
  async function handleGetProjectsGitStatus(ws, msg) {
    const requestId = msg?.requestId || null;
    const force = msg?.force === true;
    const isSocketClosed = () => typeof ws?.readyState === 'number' && ws.readyState !== 1;
    try {
      const { groups, paths } = projectWorkspaces();
      const targets = Array.isArray(msg.projectIds) ? new Set(msg.projectIds) : null;
      let statuses = Object.create(null);
      let versions = Object.create(null);
      for (const id of groups.get('') || []) {
        if (!targets || targets.has(id)) {
          statuses[id] = { isRepo: false };
          versions[id] = ++revision;
        }
      }
      groups.delete('');

      // 定向请求也返回同工作树别名。新客户端先收当前项目，旧客户端仍只收一个完整响应。
      const entries = [...groups].filter(([, ids]) => !targets || ids.some(id => targets.has(id)));
      const active = msg.incremental && entries.find(([, ids]) => ids.includes(msg.priorityId));
      async function load([root, ids], priority) {
        const result = await readSummary(root, force, priority);
        if (!result) return;
        for (const id of ids) {
          statuses[id] = result.status;
          versions[id] = result.version;
        }
      }
      /** 优先项目就绪或凑满一批即交付，避免其他慢仓库阻塞整个侧栏。 */
      function flush() {
        if (isSocketClosed()) return;
        wsSend(ws, {
          type: 'projects_git_status', requestId, statuses: { ...statuses }, versions: { ...versions },
          paths: Object.fromEntries(Object.keys(statuses).map(id => [id, paths[id]])),
        });
        statuses = Object.create(null);
        versions = Object.create(null);
      }
      if (active) entries.unshift(...entries.splice(entries.indexOf(active), 1));
      let cursor = 0;
      let flushed = false;
      await Promise.all(Array.from({ length: Math.min(concurrency, entries.length) }, async () => {
        while (cursor < entries.length && !isSocketClosed()) {
          const entry = entries[cursor++];
          await load(entry, entry === active || !!targets);
          if (msg.incremental && (entry === active || Object.keys(statuses).length >= 16)) {
            flush();
            flushed = true;
          }
        }
      }));
      if (!flushed || Object.keys(statuses).length) flush();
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
