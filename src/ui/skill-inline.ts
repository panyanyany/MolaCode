import { inlineSkillAt, isEnvironmentVariableQuery } from '../shared/skill-references';
import { isMobileInputMode } from './composer-focus';

export type InlineSkill = NonNullable<ReturnType<typeof inlineSkillAt>>;

/** 输入框保留焦点。计时从本次 $ 开始，查询变化只更新本地结果。 */
export function bindInlineSkills(input: HTMLTextAreaElement, panel: HTMLElement, menu: {
  enabled(): boolean;
  open(token: InlineSkill): void;
  update(token: InlineSkill): void;
  close(): void;
  key(event: KeyboardEvent): void;
}) {
  let token: InlineSkill | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let composing = false;
  let opened = false;
  let confirmingEnter = false;
  let mobileBlurred = false;

  function clear() {
    clearTimeout(timer);
    timer = undefined;
    token = null;
    opened = false;
    mobileBlurred = false;
  }
  function dismiss() {
    if (!token) return;
    const open = opened;
    clear();
    if (open) menu.close();
  }
  function current(allowMobileBlur = false) {
    const mobileBodyBlur = allowMobileBlur && mobileBlurred && isMobileInputMode() && document.activeElement === document.body;
    if (composing || (document.activeElement !== input && !mobileBodyBlur)
      || input.selectionStart !== input.selectionEnd || !menu.enabled()) return null;
    return inlineSkillAt(input.value, input.selectionStart);
  }
  function valid() {
    const live = current(true);
    return !!live && live.start === token?.start && live.end === token.end && live.query === token.query;
  }
  function begins(event: Event): InlineSkill | null {
    if (!panel.hidden || !(event instanceof InputEvent) || event.isComposing
      || event.inputType !== 'insertText' || event.data !== '$') return null;
    const next = current();
    return next && !next.query ? next : null;
  }
  function start(next: InlineSkill) {
    token = next;
    timer = setTimeout(() => {
      timer = undefined;
      if (!token || !valid() || !panel.hidden) return clear();
      if (isEnvironmentVariableQuery(token.query)) return;
      opened = true;
      menu.open(token);
    }, 500);
  }

  // 不拦截剪贴板本身，文件、图片和文本仍交给输入框现有流程。
  input.addEventListener('paste', dismiss);
  input.addEventListener('input', event => {
    // 菜单插入与草稿恢复会主动派发普通 input 事件，不能再次唤起补全。
    if (!token) {
      const next = begins(event);
      if (next) start(next);
      return;
    }
    const next = event instanceof InputEvent && !event.isComposing
      && !event.inputType.startsWith('insertFrom') ? current() : null;
    if (!next) return dismiss();
    if (token?.start === next.start) {
      token = next;
      if (isEnvironmentVariableQuery(next.query)) {
        if (opened) {
          // close() 会调用本绑定的 clear 回调；恢复起点和既有计时状态供后续逐键输入复用。
          const saved = token;
          menu.close();
          token = saved;
          opened = false;
        }
        return;
      }
      if (opened) menu.update(next);
      else if (timer === undefined) {
        opened = true;
        menu.open(next);
      }
      return;
    }
    dismiss();
    // 光标切换后新键入的 $ 可以开启独立会话。
    const fresh = begins(event);
    if (fresh) start(fresh);
  });
  input.addEventListener('compositionstart', () => { composing = true; dismiss(); });
  input.addEventListener('compositionend', () => { composing = false; });
  input.addEventListener('blur', event => {
    if (token && isMobileInputMode() && !event.relatedTarget) {
      mobileBlurred = true;
      if (!valid()) dismiss();
      return;
    }
    dismiss();
  });
  input.addEventListener('focus', () => {
    mobileBlurred = false;
  });
  input.addEventListener('selectionchange', () => {
    if (token && (document.activeElement === input || mobileBlurred) && !valid()) dismiss();
  });
  document.addEventListener('focusin', event => {
    if (!token || !(event.target instanceof Node)) return;
    if (!input.contains(event.target) && !panel.contains(event.target)) dismiss();
  }, true);
  document.addEventListener('pointerdown', event => {
    if (!token) return;
    const target = event.target;
    if (target instanceof Node && !input.contains(target) && !panel.contains(target)) dismiss();
  }, true);
  document.addEventListener('visibilitychange', () => { if (document.hidden) dismiss(); });
  // 保持鼠标点选时的原光标，避免 blur 先撤掉候选。
  panel.addEventListener('mousedown', event => { if (token) event.preventDefault(); });
  input.addEventListener('keydown', event => {
    if (confirmingEnter && event.key === 'Enter' && !event.repeat) confirmingEnter = false;
    else if (confirmingEnter && event.key === 'Enter') {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (!token || event.isComposing || event.keyCode === 229) return;
    if (!valid()) return dismiss();
    if (isEnvironmentVariableQuery(token.query)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      dismiss();
    } else if (!timer && !event.shiftKey && ['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) {
      if (event.key === 'Enter') confirmingEnter = true;
      event.stopImmediatePropagation();
      menu.key(event);
    } else if (event.key === 'Enter') dismiss();
  }, true);
  input.addEventListener('keyup', event => {
    if (event.key === 'Enter') confirmingEnter = false;
  }, true);
  return { clear, valid };
}
