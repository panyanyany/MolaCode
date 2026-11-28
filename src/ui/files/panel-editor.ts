import type { FileContext } from '../../shared/files';
import type { FilesApi } from './api';
import { createFileVideoView } from './panel-video';
import { loadFileEditor, type FileEditorHandle, type FileEditorModule } from './editor';
import type { FileTab, FileWorkspaceModel, FileWorkspaceState } from './model';

/** 文档渲染只响应当前标签；代际检查隔离迟到 bundle 和图片响应。 */
export function createFileDocumentView(host: HTMLElement, options: {
  model: FileWorkspaceModel; api: Pick<FilesApi, 'image' | 'contentUrl'>;
  loadEditor?: () => Promise<FileEditorModule>;
  objectUrls?: Pick<typeof URL, 'createObjectURL' | 'revokeObjectURL'>;
}) {
  let key = ''; let generation = 0; let editor: FileEditorHandle | undefined; let imageUrl = '';
  let stopVideo: (() => void) | undefined;
  let videoDocument: FileTab['file'] | undefined;
  let active: FileTab | undefined; let lastReadonly: boolean; let locationKey = '';
  const urls = options.objectUrls ?? URL;
  const reset = () => { generation++; stopVideo?.(); stopVideo = undefined; videoDocument = undefined; editor?.destroy(); editor = undefined; if (imageUrl) urls.revokeObjectURL(imageUrl); imageUrl = ''; host.replaceChildren(); };
  const synchronize = (tab: FileTab) => {
    if (!editor) return;
    editor.setValue(tab.draft);
    const readonly = tab.mode !== 'edit' || tab.file.readonly;
    if (readonly !== lastReadonly) { editor.setReadonly(readonly); lastReadonly = readonly; }
    const nextLocation = JSON.stringify(tab.location);
    if (nextLocation !== locationKey) { locationKey = nextLocation; if (tab.location) editor.focusLocation(tab.location.line, tab.location.column); }
  };
  return {
    update(state: FileWorkspaceState | undefined) {
      const tab = state?.tabs.find((item) => item.path === state.activePath);
      const nextKey = tab ? JSON.stringify([state.context.projectId, state.context.root, tab.path, tab.file.kind]) : '';
      if (!state?.visible && tab?.file.kind === 'video') { reset(); key = ''; active = undefined; return; }
      if (nextKey === key && active === tab && (tab?.file.kind !== 'video' || videoDocument === tab.file)) { if (tab) synchronize(tab); return; }
      reset(); key = nextKey; active = tab; locationKey = '';
      if (!tab) { host.textContent = '从文件树或聊天路径打开文件'; return; }
      const version = generation; const context: FileContext = { ...state.context };
      const current = () => version === generation && active === tab;
      if (tab.file.kind === 'text') {
        host.textContent = '正在加载编辑器…';
        void (options.loadEditor ?? loadFileEditor)().then((module) => {
          if (!current()) return;
          host.replaceChildren();
          editor = module.createEditor(host, { value: tab.draft, readonly: tab.mode !== 'edit' || tab.file.readonly, path: tab.path,
            onChange: (value) => { if (current()) options.model.edit(tab.path, value); },
            onSave: () => { if (current()) return options.model.save(tab.path); },
          });
          lastReadonly = tab.mode !== 'edit' || tab.file.readonly; synchronize(tab);
        }).catch((error) => { if (current()) { host.textContent = error instanceof Error ? error.message : String(error); key = ''; } });
      } else if (tab.file.kind === 'video') {
        videoDocument = tab.file;
        stopVideo = createFileVideoView(host, options.api, context, tab.path);
      } else if (tab.file.kind === 'image') {
        host.textContent = '正在加载图片…';
        void options.api.image(context, tab.path).then((blob) => {
          if (!current()) return;
          imageUrl = urls.createObjectURL(blob);
          const image = host.ownerDocument.createElement('img'); image.src = imageUrl; image.alt = tab.path; image.className = 'files-image'; host.replaceChildren(image);
        }).catch((error) => { if (current()) host.textContent = error instanceof Error ? error.message : String(error); });
      } else host.textContent = tab.file.reason || (tab.file.kind === 'directory' ? '请在文件树中浏览此目录' : '此文件不支持预览或编辑');
    },
    search() { editor?.search(); },
    destroy() { key = ''; active = undefined; reset(); },
  };
}
