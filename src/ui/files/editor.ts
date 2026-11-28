export interface FileEditorOptions {
  value: string; readonly: boolean; path: string;
  onChange(value: string): void; onSave(): void | Promise<unknown>;
}
export interface FileEditorHandle {
  getValue(): string; setValue(value: string): void; setReadonly(readonly: boolean): void;
  focusLocation(line?: number, column?: number): void; search(): void; destroy(): void;
}
export interface FileEditorModule { createEditor(host: HTMLElement, options: FileEditorOptions): FileEditorHandle }
type EditorWindow = Window & { WebcodingFileEditor?: FileEditorModule };

/** 本地 bundle 与主应用共用版本参数；失败后移除节点并允许下一次操作重试。 */
export function createFileEditorLoader(environment: { document: Document; window: EditorWindow }) {
  let pending: Promise<FileEditorModule> | undefined;
  return (): Promise<FileEditorModule> => {
    if (environment.window.WebcodingFileEditor) return Promise.resolve(environment.window.WebcodingFileEditor);
    if (pending) return pending;
    const script = environment.document.createElement('script');
    const main = environment.document.querySelector<HTMLScriptElement>('script[src*="app.next.js"]');
    const version = main ? new URL(main.src).searchParams.get('v') : '';
    script.src = `/vendor/file-editor.js${version ? `?v=${encodeURIComponent(version)}` : ''}`;
    pending = new Promise<FileEditorModule>((resolve, reject) => {
      script.onload = () => environment.window.WebcodingFileEditor ? resolve(environment.window.WebcodingFileEditor) : reject(new Error('编辑器资源未提供可用接口'));
      script.onerror = () => reject(new Error('编辑器资源加载失败，请重试'));
      environment.document.head.appendChild(script);
    }).catch((error) => { pending = undefined; script.remove(); throw error; });
    return pending;
  };
}
let load: ReturnType<typeof createFileEditorLoader> | undefined;
/** 主应用只引用类型和加载器，CodeMirror 仅在首次打开文本时下载。 */
export function loadFileEditor(): Promise<FileEditorModule> {
  if (!load) load = createFileEditorLoader({ document, window });
  return load();
}
