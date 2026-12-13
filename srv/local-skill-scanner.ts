import { access, open, readdir, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SkillDirectoryError, type NativeSkill, type SkillAdapter } from './skill-directory';

/** 读取 SKILL.md 时只截取前 64KB 解析 frontmatter，防止超大文件或特殊文件耗尽内存。 */
const MAX_FRONTMATTER_BYTES = 64 * 1024;
const INVALID_SKILL_NAME_RE = /[\x00-\x1f\x7f/]/;

export interface GlobalSkillRoot {
  dir: string;
  source: string;
}

export interface LocalSkillScanConfig {
  /** 从 cwd 向上至 .git 根逐层扫描的项目级相对目录列表。 */
  projectDirs: readonly (readonly string[])[];
  /** 按优先级从高到低返回全局技能根目录（如个人目录、内置目录）。 */
  resolveGlobalRoots(homeDir: string): readonly GlobalSkillRoot[];
  /** 插入输入框的引用前缀，默认 '/'。 */
  referencePrefix?: string;
  /** 可选覆盖宿主 HOME 目录（主要用于隔离测试）。 */
  homeDir?: string;
}

interface ScanRoot {
  dir: string;
  scope: 'project' | 'system';
  source: string;
}

/** 剥离引号标量或无引号标量尾部的 YAML 注释并还原引号内容。 */
function parseYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('"')) {
    const match = /^"((?:\\.|[^"\\])*)"(?:\s+#.*)?$/.exec(trimmed);
    if (match) {
      return match[1].replace(/\\(["\\nrt])/g, (_, ch: string) => (ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : ch));
    }
  } else if (trimmed.startsWith("'")) {
    const match = /^'((?:''|[^'])*)'(?:\s+#.*)?$/.exec(trimmed);
    if (match) return match[1].replace(/''/g, "'");
  }
  return trimmed.replace(/\s+#.*$/, '').trim();
}

/** 解析 SKILL.md 顶部的 YAML frontmatter，提取 name 和 description。 */
export function parseSkillFrontmatter(markdown: string): { name?: string; description?: string } {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(markdown);
  if (!match) return {};
  const lines = match[1].split(/\r?\n/);
  const fields: Record<string, string> = {};

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const keyMatch = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(line);
    // 顶层出现非键值/非注释行说明前导 --- 并非闭合的 YAML frontmatter（可能误匹配到正文分隔线）。
    if (!keyMatch) return {};
    const key = keyMatch[1].toLowerCase();
    const rest = keyMatch[2].trim();
    const blockMatch = /^([>|])(?:[1-9]?[+-]?|[+-]?[1-9]?)(?:\s+#.*)?$/.exec(rest);

    if (blockMatch || !rest) {
      const folded = !blockMatch || blockMatch[1] === '>';
      const blockLines: string[] = [];
      let baseIndent: number | null = null;
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1];
        if (!nextLine.trim()) {
          blockLines.push('');
          i++;
          continue;
        }
        const indentMatch = /^([ \t]+)/.exec(nextLine);
        if (!indentMatch) break;
        const indent = indentMatch[1].length;
        if (baseIndent === null) baseIndent = indent;
        if (indent < baseIndent) break;
        blockLines.push(nextLine.slice(baseIndent));
        i++;
      }
      while (blockLines.length && blockLines[blockLines.length - 1] === '') blockLines.pop();
      fields[key] = folded
        ? blockLines.map(item => item.trim()).join('\n').replace(/([^\n])\n([^\n])/g, '$1 $2').trim()
        : blockLines.join('\n').trim();
    } else {
      fields[key] = parseYamlScalar(rest);
    }
  }

  return {
    ...(fields.name ? { name: fields.name } : {}),
    ...(fields.description !== undefined ? { description: fields.description } : {}),
  };
}

/** 校验技能名合法性，拒绝控制字符与路径分隔符。 */
function sanitizeSkillName(candidate: string | undefined, fallback: string): string {
  const cleaned = candidate?.trim();
  if (cleaned && !INVALID_SKILL_NAME_RE.test(cleaned)) return cleaned;
  const safeFallback = fallback.trim();
  return safeFallback && !INVALID_SKILL_NAME_RE.test(safeFallback) ? safeFallback : '';
}

/** 有界读取普通文件头部文本，过滤目录/FIFO 等非普通文件并避免大文件占用过多内存。 */
async function readFrontmatterHead(filePath: string): Promise<string | null> {
  const info = await stat(filePath);
  if (!info.isFile()) return null;
  const bytesToRead = Math.min(info.size, MAX_FRONTMATTER_BYTES);
  if (bytesToRead <= 0) return '';
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(bytesToRead);
    const { bytesRead } = await handle.read(buffer, 0, bytesToRead, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** 检查目录中是否存在 .git，用于确定向上扫描的仓库根目录边界。 */
async function hasGitMarker(dir: string): Promise<boolean> {
  try {
    await access(path.join(dir, '.git'));
    return true;
  } catch {
    return false;
  }
}

/** 从当前工作目录向上收集到仓库根为止的祖先目录，未找到 .git 时仅扫描当前目录。 */
async function collectProjectDirs(cwd: string): Promise<string[]> {
  const start = path.resolve(cwd);
  const dirs: string[] = [];
  let current = start;
  while (true) {
    dirs.push(current);
    if (await hasGitMarker(current)) return dirs;
    const parent = path.dirname(current);
    if (parent === current) return [start];
    current = parent;
  }
}

function isMissingError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function compareByCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 通用本地技能目录扫描器：按项目 > 全局优先级扫描 SKILL.md，支持软链接去重与同名覆盖。 */
export function createLocalSkillAdapter(config: LocalSkillScanConfig): SkillAdapter {
  const prefix = config.referencePrefix ?? '/';
  return async ({ cwd }) => {
    const homeDir = path.resolve(config.homeDir || os.homedir());
    const globalRoots = config.resolveGlobalRoots(homeDir);
    // 排除与全局目录重合的候选路径，防止 cwd 位于 homeDir 或 $HOME 含 .git 时把个人技能误判为「本项目」。
    const globalDirSet = new Set(globalRoots.map(root => path.resolve(root.dir)));
    const projectDirs = await collectProjectDirs(cwd);

    const roots: ScanRoot[] = [];
    for (const dir of projectDirs) {
      for (const segments of config.projectDirs) {
        const candidate = path.resolve(dir, ...segments);
        if (globalDirSet.has(candidate)) continue;
        roots.push({ dir: candidate, scope: 'project', source: '本项目' });
      }
    }
    for (const globalRoot of globalRoots) {
      roots.push({ dir: path.resolve(globalRoot.dir), scope: 'system', source: globalRoot.source });
    }

    const skills: NativeSkill[] = [];
    const seenPaths = new Set<string>();
    const seenNames = new Set<string>();
    let partial = false;

    for (const root of roots) {
      let entries;
      try {
        entries = await readdir(root.dir, { withFileTypes: true });
      } catch (error) {
        if (!isMissingError(error)) partial = true;
        continue;
      }

      // 使用与 locale 无关的码点排序，确保同目录同名覆盖顺序跨平台一致。
      const candidates = entries
        .filter(entry => entry.isDirectory() || entry.isSymbolicLink())
        .sort((a, b) => compareByCodePoint(a.name, b.name));

      const scanned = await Promise.all(candidates.map(async entry => {
        const skillFile = path.join(root.dir, entry.name, 'SKILL.md');
        let resolvedFile: string;
        try {
          resolvedFile = await realpath(skillFile);
        } catch (error) {
          return { partial: !isMissingError(error) };
        }
        let content: string | null;
        try {
          content = await readFrontmatterHead(resolvedFile);
        } catch (error) {
          return { partial: !isMissingError(error) };
        }
        if (content === null) return { partial: false };
        const meta = parseSkillFrontmatter(content);
        const name = sanitizeSkillName(meta.name, entry.name);
        if (!name) return { partial: false };
        return { partial: false, resolvedFile, name, description: meta.description || '' };
      }));

      for (const item of scanned) {
        if (item.partial) partial = true;
        if (!item.resolvedFile || !item.name) continue;
        if (seenPaths.has(item.resolvedFile) || seenNames.has(item.name)) continue;
        seenPaths.add(item.resolvedFile);
        seenNames.add(item.name);
        skills.push({
          name: item.name,
          path: item.resolvedFile,
          description: item.description,
          scope: root.scope,
          source: root.source,
          reference: `${prefix}${item.name}`,
          enabled: true,
        });
      }
    }

    if (partial && !skills.length) {
      throw new SkillDirectoryError('unavailable', '技能目录读取失败，请重试。');
    }
    return { skills, ...(partial ? { partial: true } : {}) };
  };
}
