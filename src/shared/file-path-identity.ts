/** 只对 Windows 路径统一分隔符，POSIX 的反斜杠仍是文件名字符。 */
export function filePathKey(path: string): string {
  const windows = /^[a-z]:[\\/]/i.test(path);
  const value = windows ? path[0].toUpperCase() + path.slice(1).replace(/\\/g, '/') : path;
  return value.replace(/\/+$/, '') || '/';
}

/** 比较路径边界，不能把 dir 与 directory 当成父子。 */
export function filePathContains(parent: string, path: string): boolean {
  const root = filePathKey(parent); const child = filePathKey(path);
  return child === root || child.startsWith(root === '/' ? root : `${root}/`);
}

/** 使用规范比较键获取后缀，输出沿用新根的分隔符。 */
export function replaceFilePathPrefix(path: string, parent: string, replacement: string): string {
  const suffix = filePathKey(path).slice(filePathKey(parent).length).replace(/^\//, '');
  const separator = /^[a-z]:\\/i.test(replacement) ? '\\' : '/';
  const root = /^[a-z]:[\\/]/i.test(replacement) ? replacement.replace(/[\\/]+$/, '') : replacement.replace(/\/+$/, '');
  return suffix ? `${root}${separator}${suffix.replace(/\//g, separator)}` : replacement;
}

/** 只按路径平台拆分父目录；错误示范：POSIX 名称中的反斜杠不是目录边界。 */
export function filePathParent(path: string): string {
  const key = filePathKey(path);
  const parent = key.slice(0, key.lastIndexOf('/')) || '/';
  const root = /^[a-z]:$/i.test(parent) ? `${parent}/` : parent;
  return /^[a-z]:\\/i.test(path) ? root.replace(/\//g, '\\') : root;
}

/** 显示名称与管理操作共用分隔符规则，POSIX 反斜杠原样保留。 */
export function filePathName(path: string): string {
  const key = filePathKey(path);
  return key.slice(key.lastIndexOf('/') + 1) || path;
}

/** 连接单个目录项，不将 POSIX 文件名的反斜杠转换成分隔符。 */
export function filePathJoin(parent: string, name: string): string {
  const separator = /^[a-z]:\\/i.test(parent) ? '\\' : '/';
  const key = filePathKey(parent);
  return `${key}${key === '/' ? '' : '/'}${name}`.replace(/\//g, separator);
}

/** 返回根到目标的展开路径；项目外目标由调用者单独展示。 */
export function fileDirectoryPaths(root: string, path: string): string[] {
  if (!filePathContains(root, path)) return [];
  const parts = filePathKey(path).slice(filePathKey(root).length).split('/').filter(Boolean);
  const paths = [root];
  for (const part of parts) paths.push(filePathJoin(paths[paths.length - 1], part));
  return paths;
}
