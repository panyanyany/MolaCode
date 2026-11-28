import type { FileContext } from '../../shared/files';
import type { FilesApi } from './api';
import { downloadFile } from './download';

/** 原生播放器按需请求 Range；切标签/隐藏时停止传输，迟到授权不能重新挂载旧视频。 */
export function createFileVideoView(host: HTMLElement, api: Pick<FilesApi, 'contentUrl'>, context: FileContext, path: string) {
  const controller = new AbortController();
  const video = host.ownerDocument.createElement('video');
  video.controls = true; video.playsInline = true; video.preload = 'metadata'; video.className = 'files-video';
  video.setAttribute('aria-label', `视频预览 ${path}`);
  const status = host.ownerDocument.createElement('p'); status.textContent = '正在准备视频预览…';
  const download = host.ownerDocument.createElement('button'); download.type = 'button'; download.textContent = '下载视频';
  download.onclick = () => {
    void downloadFile(api, context, path).catch(error => {
      if (!controller.signal.aborted) status.textContent = error instanceof Error ? error.message : String(error);
    });
  };
  const help = host.ownerDocument.createElement('div'); help.className = 'files-video-help'; help.append(status, download);
  host.replaceChildren(video, help);
  video.onloadedmetadata = () => { status.textContent = '视频只读预览 · 按需加载，可拖动播放进度'; };
  video.onerror = () => { status.textContent = '无法播放：浏览器可能不支持此视频编码，或文件已变化/登录已失效。可下载后使用本地播放器打开。'; };
  void api.contentUrl(context, path, 'video', controller.signal).then(url => {
    if (!controller.signal.aborted) video.src = url;
  }).catch(error => {
    if (!controller.signal.aborted) status.textContent = error instanceof Error ? error.message : String(error);
  });
  return () => {
    controller.abort(); video.onloadedmetadata = null; video.onerror = null;
    video.pause(); video.removeAttribute('src'); video.load();
  };
}
