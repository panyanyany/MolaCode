import { basicSetup } from 'codemirror';
import { Compartment, EditorState, Prec, Text } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { openSearchPanel, search } from '@codemirror/search';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import type { FileEditorHandle, FileEditorOptions } from './editor';

/** 按文件后缀选成熟语言包，未包含的语言仍可作为纯文本完整编辑。 */
function language(path: string) {
  if (/\.[cm]?[jt]sx?$/i.test(path)) return javascript({ typescript: /\.[cm]?tsx?$/i.test(path), jsx: /[jt]sx$/i.test(path) });
  if (/\.(json|jsonc)$/i.test(path)) return json();
  if (/\.(md|mdx|markdown)$/i.test(path)) return markdown();
  if (/\.(html?|vue|svelte)$/i.test(path)) return html();
  if (/\.(css|less|scss)$/i.test(path)) return css();
  return [];
}
const editable = (readonly: boolean) => [EditorState.readOnly.of(readonly), EditorView.editable.of(!readonly)];
const theme = EditorView.theme({
  '&': { height: '100%', color: 'var(--text-primary)', backgroundColor: 'var(--surface)' },
  '.cm-scroller': { overflow: 'auto', fontFamily: 'var(--font-mono)', fontSize: '13px' },
  '.cm-gutters': { backgroundColor: 'var(--bg-secondary)', color: 'var(--text-muted)', borderRightColor: 'var(--border-color)' },
  '.cm-content': { caretColor: 'var(--text-primary)', minHeight: '160px' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'var(--accent-light)' },
  '.cm-panels': { color: 'var(--text-primary)', backgroundColor: 'var(--bg-secondary)' },
  '.cm-search input': { backgroundColor: 'var(--surface)', color: 'var(--text-primary)' },
  '&.cm-focused': { outline: 'none' },
});

/** 暴露官方无 DOM 状态入口，便于验证只读、查找和替换草稿行为。 */
export function createFileEditorState(options: FileEditorOptions, compartment = new Compartment(), changed = options.onChange, lineEndings = new Compartment()) {
  return EditorState.create({ doc: options.value, extensions: [basicSetup, search(), language(options.path), theme,
    lineEndings.of(EditorState.lineSeparator.of(options.value.includes('\r\n') ? '\r\n' : '\n')),
    compartment.of(editable(options.readonly)),
    Prec.highest(keymap.of([{ key: 'Mod-s', preventDefault: true, run: () => { void options.onSave(); return true; } }])),
    EditorView.updateListener.of((update) => { if (update.docChanged) changed(update.state.sliceDoc()); }),
  ] });
}

/** 编辑器只维护视图；所有草稿、保存和项目生命周期由工作区模型管理。 */
export function createEditor(host: HTMLElement, options: FileEditorOptions): FileEditorHandle {
  const readonly = new Compartment(); const lineEndings = new Compartment(); let suppress = false;
  const view = new EditorView({ parent: host, state: createFileEditorState(options, readonly, (value) => { if (!suppress) options.onChange(value); }, lineEndings) });
  return {
    getValue: () => view.state.sliceDoc(),
    setValue(value) {
      if (value === view.state.sliceDoc()) return;
      suppress = true;
      // 重新加载可以改变行尾；显式 Text 保留逻辑行，序列化继续沿用磁盘原始 CRLF/LF。
      try { view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: Text.of(value.split(/\r\n|\n/)) }, effects: lineEndings.reconfigure(EditorState.lineSeparator.of(value.includes('\r\n') ? '\r\n' : '\n')) }); } finally { suppress = false; }
    },
    setReadonly: (value) => { view.dispatch({ effects: readonly.reconfigure(editable(value)) }); },
    focusLocation(line = 1, column = 1) {
      const selected = view.state.doc.line(Math.min(view.state.doc.lines, Math.max(1, Math.floor(line) || 1)));
      const position = Math.min(selected.to, selected.from + Math.max(0, Math.floor(column) - 1 || 0));
      view.dispatch({ selection: { anchor: position }, effects: EditorView.scrollIntoView(position, { y: 'center' }) }); view.focus();
    },
    search: () => { openSearchPanel(view); },
    destroy: () => view.destroy(),
  };
}
