import type { FileContext } from '../../shared/files';
import type { FilesApi } from './api';
import { filePathName } from '../../shared/file-path-identity';

/** 交给浏览器原生下载管理器，不先把大文件转成 Blob 占用页面内存。 */
export async function downloadFile(api: Pick<FilesApi, 'contentUrl'>, context: FileContext, path: string): Promise<void> {
  const url = await api.contentUrl(context, path, 'download');
  const link = document.createElement('a');
  link.href = url; link.download = filePathName(path); link.hidden = true;
  document.body.appendChild(link);
  try { link.click(); } finally { link.remove(); }
}
