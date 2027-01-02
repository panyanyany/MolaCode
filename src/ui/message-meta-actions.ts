import type { CopyFormat } from './assistant-copy';

type CopyTextFn = (text: string, onCopied?: () => void, onFailed?: () => void) => void;
type ActionMenuOptions = {
  copyText: CopyTextFn;
  text: string;
  resolveText?: ((wrap: HTMLDivElement, format: CopyFormat) => string) | null;
  onRebuildSession?: (() => void) | null;
  onTruncateSessionForEdit?: (() => void) | null;
};

const COPY_RESET_MS = 1200;

function createButton(label: string, ariaLabel: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'msg-meta-btn';
  button.textContent = label;
  button.setAttribute('aria-label', ariaLabel);
  return button;
}

function createItem(label: string, ariaLabel: string, disabled: boolean, onClick: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'msg-meta-menu-item';
  button.textContent = label;
  button.setAttribute('aria-label', ariaLabel);
  button.disabled = disabled;
  button.addEventListener('click', onClick);
  return button;
}

function attachMenuRoot(wrap: HTMLDivElement, trigger: HTMLButtonElement, menu: HTMLDivElement): void {
  const closeMenu = () => {
    menu.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
  };

  trigger.addEventListener('click', (event) => {
    event.stopPropagation();
    menu.hidden = !menu.hidden;
    trigger.setAttribute('aria-expanded', menu.hidden ? 'false' : 'true');
  });

  menu.addEventListener('click', (event) => {
    event.stopPropagation();
  });

  document.addEventListener('click', closeMenu, { once: true });

  wrap.appendChild(trigger);
  wrap.appendChild(menu);
}

export function createMessageActionMenu(options: ActionMenuOptions): HTMLDivElement {
  const wrap = document.createElement('div');
  wrap.className = 'msg-meta-menu-wrap';

  const trigger = createButton('⋯', '消息操作菜单');
  trigger.classList.add('msg-meta-menu-trigger');
  trigger.setAttribute('aria-expanded', 'false');

  const menu = document.createElement('div');
  menu.className = 'msg-meta-menu';
  menu.hidden = true;
  attachMenuRoot(wrap, trigger, menu);

  // 助手回复提供两种格式，用户消息沿用原有的单项复制。
  function addCopyItem(label: string, format: CopyFormat, ariaLabel = label): void {
    let resetTimer: number | undefined;
    // 连续点击始终恢复原始格式名。
    function feedback(text: string): void {
      window.clearTimeout(resetTimer);
      copyButton.textContent = text;
      resetTimer = window.setTimeout(() => { copyButton.textContent = label; }, COPY_RESET_MS);
    }
    const copyButton = createItem(label, ariaLabel, !(options.text || options.resolveText), () => {
      const resolvedText = options.resolveText?.(wrap, format) ?? options.text.trim();
      if (!resolvedText) return;
      options.copyText(resolvedText, () => feedback('已复制'), () => feedback('复制失败'));
      menu.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
    });
    menu.appendChild(copyButton);
  }
  if (options.resolveText) {
    addCopyItem('复制纯文本', 'plain');
    addCopyItem('复制 Markdown', 'markdown');
  } else {
    addCopyItem('复制', 'plain', '复制消息');
  }
  if (typeof options.onRebuildSession === 'function') {
    const rebuildButton = createItem('重建会话', '重建会话', false, () => {
      options.onRebuildSession?.();
      menu.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
    });
    menu.appendChild(rebuildButton);
  }
  if (typeof options.onTruncateSessionForEdit === 'function') {
    const editButton = createItem('截断会话并编辑', '截断会话并编辑', false, () => {
      options.onTruncateSessionForEdit?.();
      menu.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
    });
    menu.appendChild(editButton);
  }
  return wrap;
}
