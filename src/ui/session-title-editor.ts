/** 会话标题编辑仅归属于一个会话；重绘卸载不能冒充用户主动失焦。 */
interface EditingTitle {
  sessionId: string;
  originalTitle: string;
  latestTitle: string;
  row: HTMLElement;
  title: HTMLElement;
  right: HTMLElement | null;
  input: HTMLInputElement;
  suspended: boolean;
}

/** 只管理编辑生命周期；请求发送、列表分组和行可访问标签同步由调用方注入。 */
export function createSessionTitleEditor(
  rename: (sessionId: string, title: string) => void,
  onTitleDisplayChange?: (row: HTMLElement, title: string) => void,
) {
  let editing: EditingTitle | null = null;

  /** 先结束归属再发送，防止同步回执重绘再次触发保存。 */
  function finish(save: boolean): void {
    const state = editing;
    if (!state) return;
    editing = null;
    const draft = state.input.value.trim() || state.originalTitle;
    const changed = save && draft !== state.originalTitle;
    const title = changed ? draft : state.latestTitle;
    state.title.textContent = title;
    state.title.title = title;
    state.input.replaceWith(state.title);
    if (onTitleDisplayChange) onTitleDisplayChange(state.row, title);
    else state.row.setAttribute('aria-label', `会话: ${title || 'Untitled'}`);
    if (state.right) state.right.style.display = '';
    if (changed) rename(state.sessionId, draft);
  }

  /** 重复点击当前编辑器不重建输入框；切换编辑对象沿用主动失焦保存。 */
  function start(row: HTMLElement, session: { id: string; title?: string }): void {
    if (editing?.sessionId === session.id) return;
    if (editing) finish(true);
    const title = row.querySelector<HTMLElement>('.session-item-title')!;
    const input = document.createElement('input');
    input.className = 'session-item-edit-input';
    input.value = session.title || '';
    input.maxLength = 100;
    const right = row.querySelector<HTMLElement>('.session-item-right');
    const state: EditingTitle = { sessionId: session.id, originalTitle: input.value, latestTitle: input.value,
      row, title, right, input, suspended: false };
    editing = state;
    input.addEventListener('blur', () => {
      // 错误示范：列表清空也会触发 blur；不区分卸载会把未确认草稿发出去。
      if (editing === state && !state.suspended) finish(true);
    });
    input.addEventListener('keydown', event => {
      if (editing !== state) return;
      // 与输入区保持相同口径；错误示范：候选确认 Enter 会提前保存尚在组合中的中文。
      if (event.isComposing || event.keyCode === 229 || event.which === 229) return;
      if (event.key === 'Enter') { event.preventDefault(); input.blur(); }
      if (event.key === 'Escape') finish(false);
    });
    title.replaceWith(input);
    if (right) right.style.display = 'none';
    input.focus();
    input.select();
  }

  /** 只在同步重绘期间暂停 blur；其他会话状态仍正常更新，不冻结整个列表。 */
  function preserveDuringRender(list: HTMLElement, render: () => void): void {
    const state = editing;
    if (!state) { render(); return; }
    const focused = document.activeElement === state.input;
    const { selectionStart, selectionEnd, selectionDirection } = state.input;
    state.suspended = true;
    try {
      render();
      if (editing === state) {
        const row = Array.from(list.querySelectorAll<HTMLElement>('.session-item'))
          .find(item => item.dataset.id === state.sessionId);
        if (!row) {
          // 被删除、过滤或折叠时退出编辑，不把不可见草稿提交给服务器。
          finish(false);
        } else {
          state.row = row;
          state.title = row.querySelector<HTMLElement>('.session-item-title')!;
          state.latestTitle = state.title.textContent || '';
          state.right = row.querySelector<HTMLElement>('.session-item-right');
          state.title.replaceWith(state.input);
          if (state.right) state.right.style.display = 'none';
          if (focused) {
            state.input.focus({ preventScroll: true });
            state.input.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
          }
        }
      }
    } catch (error) {
      // 渲染异常直接上抛原堆栈，不留下可被之后 blur 误提交的旧编辑器。
      editing = null;
      throw error;
    } finally { state.suspended = false; }
  }

  return { start, preserveDuringRender };
}
