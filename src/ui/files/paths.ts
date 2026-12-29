import type { FileLocation } from '../../shared/files';

const INLINE_LOCAL_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;

/** 将本机路径 URI（file:// 与 sandbox:/，含可选 #L10-L20 行号）规范为普通本地路径；拒绝远端主机与 UNC。 */
export function parseLocalFileUri(raw: string): string | null {
  const trimmed = raw.trim();
  let body: string | null = null;
  if (/^file:\/\//i.test(trimmed)) {
    body = trimmed.slice('file://'.length);
    if (/^localhost\//i.test(body)) {
      body = body.slice('localhost'.length);
    } else if (!body.startsWith('/')) {
      // 拒绝 file://remote-host/share/... 形式的非本机 URI。
      return null;
    }
  } else if (/^sandbox:/i.test(trimmed)) {
    // 兼容 Codex/OpenAI 输出的 sandbox:/mnt/data/... 与 sandbox:///mnt/data/...，拒绝 sandbox://host/...。
    const rest = trimmed.slice('sandbox:'.length);
    if (rest.startsWith('///')) body = rest.slice(2);
    else if (rest.startsWith('/') && !rest.startsWith('//')) body = rest;
    else return null;
  } else {
    return null;
  }
  // 拒绝 file:////remote-host/share 或 file://localhost//remote-host/share 形式的 UNC 远端路径。
  if (body.startsWith('//') || body.startsWith('\\\\')) return null;
  const hashIndex = body.indexOf('#');
  let pathname = hashIndex >= 0 ? body.slice(0, hashIndex) : body;
  const hash = hashIndex >= 0 ? body.slice(hashIndex) : '';
  if (pathname.includes('?')) return null;
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (pathname.startsWith('//') || pathname.startsWith('\\\\')) return null;
  if (/^\/[A-Za-z]:[\\/]/.test(pathname)) {
    pathname = pathname.slice(1);
  }
  if (!pathname) return null;
  if (!hash) return pathname;
  // 兼容编辑器常用的 #L10 或 #L10-L20 片段，统一折叠为单行定位符供 extractFileLocation 解析。
  const rangeMatch = hash.match(/^#L([1-9]\d*)(?:-L?[1-9]\d*)?$/i);
  if (!rangeMatch) return null;
  return `${pathname}#L${rangeMatch[1]}`;
}

/** 判断本地路径是否指向浏览器与服务端共同支持的常见栅格图片扩展名（最终仍由服务端按魔数校验）。 */
export function isInlineLocalImagePath(filePath: string): boolean {
  const normalized = String(filePath || '').trim();
  return !!normalized && INLINE_LOCAL_IMAGE_EXT_RE.test(normalized);
}

/** 只识别文件路径语法，不扫描磁盘；网址、邮件与明确的接口地址不成为文件候选。 */
export function extractFileLocation(raw: string): FileLocation | null {
  const trimmed = raw.trim();
  const isFileUri = /^(?:file:\/\/|sandbox:)/i.test(trimmed);
  const unwrapped = isFileUri ? parseLocalFileUri(trimmed) : trimmed;
  if (!unwrapped) return null;
  let path = unwrapped;
  if (!path || /[\r\n\0<>"`|?*]/.test(path) || path.startsWith('//') || path.startsWith('\\\\')) return null;
  // 仅对非 file:// 且不含路径分隔符的裸词拦截 @（防 user@example.org 误判），放行 icon@2x.png / @scope/pkg 等真实路径。
  if (!isFileUri && !/[\\/]/.test(path) && path.includes('@')) return null;
  const locator = path.match(/(?::([1-9]\d*)(?::([1-9]\d*))?|#L([1-9]\d*))$/);
  const location: FileLocation = { path: '' };
  if (locator) {
    location.line = Number(locator[1] || locator[3]);
    if (locator[2]) location.column = Number(locator[2]);
    if (!Number.isSafeInteger(location.line) || (location.column && !Number.isSafeInteger(location.column))) return null;
    path = path.slice(0, -locator[0].length);
  }
  const windows = /^[A-Za-z]:[\\/]/.test(path);
  if ((!windows && path.includes(':')) || path.includes('#') || /^[A-Za-z][\w+.-]*:\/\//.test(path)) return null;
  if (/^(?:\/|\.\/)?(?:api|v\d+)(?:\/|$)/i.test(path)) return null;
  if (path === '/' || windows && path.length === 3) { location.path = path; return location; }
  if (!/[\\/]/.test(path) && !/^(?:\.[\w-]+|[\w-]+(?:\.[\w-]+)+)$/.test(path)) return null;
  if (/\s[;&]/.test(path) || /(?:^|\/)\s*$/.test(path)) return null;
  location.path = path;
  return location;
}

/** 判断给定路径是否为 POSIX 或 Windows 绝对路径。 */
export function isAbsoluteFilePath(filePath: string): boolean {
  return filePath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(filePath);
}

/** 用消息绑定的根目录进行词法归一化；不读取随会话切换变化的全局 cwd。 */
export function resolveClientFileLocation(raw: string, root: string): FileLocation {
  const location = extractFileLocation(raw);
  if (!location) throw new Error('无效文件路径');
  const absolute = isAbsoluteFilePath(location.path);
  if (!absolute && !root.trim()) throw new Error('请先选择项目');
  const input = absolute ? location.path : `${root.replace(/[\\/]$/, '')}/${location.path}`;
  const windows = /^[A-Za-z]:[\\/]/.test(input);
  if (!windows && !input.startsWith('/')) throw new Error('项目根目录必须是绝对路径');
  const prefix = windows ? input.slice(0, 2) : '';
  const segments = (windows ? input.slice(2).replace(/\\/g, '/') : input).split('/');
  const parts: string[] = [];
  for (const segment of segments) {
    if (!segment || segment === '.') continue;
    if (segment === '..') parts.pop();
    else parts.push(segment);
  }
  return { ...location, path: windows ? `${prefix}\\${parts.join('\\')}` : `/${parts.join('/')}` };
}
