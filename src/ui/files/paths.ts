import type { FileLocation } from '../../shared/files';

/** 只识别文件路径语法，不扫描磁盘；网址、邮件与明确的接口地址不成为文件候选。 */
export function extractFileLocation(raw: string): FileLocation | null {
  let path = raw.trim();
  if (!path || /[\r\n\0<>"`|?*]/.test(path) || path.includes('@') || path.startsWith('//') || path.startsWith('\\\\')) return null;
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

/** 用消息绑定的根目录进行词法归一化；不读取随会话切换变化的全局 cwd。 */
export function resolveClientFileLocation(raw: string, root: string): FileLocation {
  const location = extractFileLocation(raw);
  if (!location) throw new Error('无效文件路径');
  const absolute = location.path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(location.path);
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
