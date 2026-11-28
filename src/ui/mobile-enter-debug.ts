type MobileEnterDebugOptions = {
  enabled?: boolean;
};

function copyDebugText(text: string): boolean {
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export function createMobileEnterDebug(options: MobileEnterDebugOptions = {}) {
  const enabled = options.enabled === true;
  let pendingSendTimer: number | null = null;
  let suppressLineBreakUntil = 0;
  let panel: HTMLDivElement | null = null;
  let panelBody: HTMLDivElement | null = null;
  let collapsed = true;
  const lines: string[] = [];

  function isSuppressionActive(): boolean {
    return Date.now() < suppressLineBreakUntil;
  }

  function cleanupStrayNewline(textarea: HTMLTextAreaElement): void {
    const value = textarea.value;
    if (/^\n+$/.test(value)) {
      textarea.value = '';
      log('mobile-enter', { action: 'cleanup-stray-newline', removed: value.length });
    }
  }

  function renderPanel(): void {
    if (!panel || !panelBody) return;
    panelBody.innerHTML = '';
    for (const line of lines) {
      const row = document.createElement('div');
      row.textContent = line;
      panelBody.appendChild(row);
    }
    panel.style.width = collapsed ? '18px' : '';
    panel.style.height = collapsed ? '18px' : '';
    panel.style.minHeight = collapsed ? '18px' : '';
    panel.style.padding = collapsed ? '0' : '8px';
    panel.style.overflow = collapsed ? 'hidden' : 'auto';
    panelBody.style.display = collapsed ? 'none' : 'block';
  }

  function ensurePanel(): void {
    if (panel) return;
    panel = document.createElement('div');
    panel.id = 'mobile-enter-debug-panel';
    panel.style.position = 'fixed';
    panel.style.left = '8px';
    panel.style.right = '8px';
    panel.style.bottom = '8px';
    panel.style.zIndex = '99999';
    panel.style.maxHeight = '36vh';
    panel.style.overflow = 'auto';
    panel.style.padding = '8px';
    panel.style.background = 'rgba(15, 23, 42, 0.92)';
    panel.style.color = '#e2e8f0';
    panel.style.border = '1px solid rgba(148, 163, 184, 0.35)';
    panel.style.borderRadius = '10px';
    panel.style.font = '12px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace';
    panel.style.whiteSpace = 'pre-wrap';
    panel.style.wordBreak = 'break-word';

    const header = document.createElement('div');
    header.style.position = 'sticky';
    header.style.top = '0';
    header.style.display = 'flex';
    header.style.alignItems = 'center';
    header.style.gap = '6px';
    header.style.background = 'rgba(15,23,42,0.98)';
    header.style.padding = '0 0 6px 0';
    header.style.marginBottom = '6px';
    header.style.borderBottom = '1px solid rgba(148,163,184,0.25)';

    const title = document.createElement('div');
    title.textContent = 'mobile-enter-debug';
    title.style.flex = '1';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.textContent = '复制';
    copyBtn.style.border = '1px solid rgba(148,163,184,0.35)';
    copyBtn.style.background = 'rgba(30,41,59,0.95)';
    copyBtn.style.color = '#e2e8f0';
    copyBtn.style.borderRadius = '6px';
    copyBtn.style.padding = '2px 6px';
    copyBtn.style.font = 'inherit';
    copyBtn.addEventListener('click', () => {
      const text = lines.join('\n');
      const done = navigator.clipboard && typeof navigator.clipboard.writeText === 'function'
        ? navigator.clipboard.writeText(text).then(() => true).catch(() => copyDebugText(text))
        : Promise.resolve(copyDebugText(text));
      done.then((ok) => {
        copyBtn.textContent = ok ? '已复制' : '失败';
        window.setTimeout(() => {
          copyBtn.textContent = '复制';
        }, 1200);
      });
    });

    const collapseBtn = document.createElement('button');
    collapseBtn.type = 'button';
    collapseBtn.textContent = '•';
    collapseBtn.title = '收起/展开';
    collapseBtn.style.border = '1px solid rgba(148,163,184,0.35)';
    collapseBtn.style.background = 'rgba(30,41,59,0.95)';
    collapseBtn.style.color = '#e2e8f0';
    collapseBtn.style.borderRadius = '999px';
    collapseBtn.style.width = '18px';
    collapseBtn.style.height = '18px';
    collapseBtn.style.padding = '0';
    collapseBtn.style.lineHeight = '1';
    collapseBtn.style.font = 'inherit';
    collapseBtn.addEventListener('click', () => {
      collapsed = !collapsed;
      collapseBtn.textContent = collapsed ? '•' : '–';
      copyBtn.style.display = collapsed ? 'none' : '';
      title.style.display = collapsed ? 'none' : '';
      header.style.marginBottom = collapsed ? '0' : '6px';
      header.style.paddingBottom = collapsed ? '0' : '6px';
      header.style.borderBottom = collapsed ? 'none' : '1px solid rgba(148,163,184,0.25)';
      renderPanel();
    });
    collapseBtn.textContent = collapsed ? '•' : '–';
    copyBtn.style.display = collapsed ? 'none' : '';
    title.style.display = collapsed ? 'none' : '';
    header.style.marginBottom = collapsed ? '0' : '6px';
    header.style.paddingBottom = collapsed ? '0' : '6px';
    header.style.borderBottom = collapsed ? 'none' : '1px solid rgba(148,163,184,0.25)';

    header.appendChild(title);
    header.appendChild(copyBtn);
    header.appendChild(collapseBtn);
    panel.appendChild(header);

    panelBody = document.createElement('div');
    panel.appendChild(panelBody);

    document.body.appendChild(panel);
  }

  function log(event: string, payload: any = {}): void {
    if (!enabled) return;
    const line = `[mobile-enter-debug] ${event} ${JSON.stringify(payload)}`;
    console.debug(line);
    ensurePanel();
    lines.push(line);
    while (lines.length > 12) lines.shift();
    renderPanel();
    if (panel && !collapsed) {
      panel.scrollTop = panel.scrollHeight;
    }
  }

  return {
    logInput(value: string): void {
      log('input', {
        valueTail: String(value || '').slice(-20),
        valueLength: String(value || '').length,
      });
    },
    handleBeforeInput(event: InputEvent, value: string): void {
      log('beforeinput', {
        inputType: event.inputType || null,
        data: event.data ?? null,
        valueTail: String(value || '').slice(-20),
      });
      if (event.inputType === 'insertLineBreak' && isSuppressionActive()) {
        event.preventDefault();
        log('mobile-enter', { action: 'prevent-line-break-after-send' });
        return;
      }
      if (event.inputType === 'insertLineBreak' && pendingSendTimer) {
        clearTimeout(pendingSendTimer);
        pendingSendTimer = null;
      }
    },
    logKeydown(event: KeyboardEvent): void {
      log('keydown', {
        key: event.key,
        code: event.code,
        keyCode: event.keyCode,
        which: event.which,
        shiftKey: !!event.shiftKey,
        isComposing: !!event.isComposing,
      });
    },
    logAction(action: string, payload: any = {}): void {
      log(action, payload);
    },
    clearPendingSend(): void {
      if (!pendingSendTimer) return;
      clearTimeout(pendingSendTimer);
      pendingSendTimer = null;
    },
    shouldDeferMobileEnter(event: KeyboardEvent): boolean {
      return !!(event.isComposing || event.keyCode === 229 || event.which === 229);
    },
    notifyWillSend(textarea?: HTMLTextAreaElement | null): void {
      if (pendingSendTimer) {
        clearTimeout(pendingSendTimer);
        pendingSendTimer = null;
      }
      suppressLineBreakUntil = Date.now() + 400;
      if (!textarea) return;
      window.setTimeout(() => cleanupStrayNewline(textarea), 0);
      window.setTimeout(() => cleanupStrayNewline(textarea), 80);
      window.setTimeout(() => cleanupStrayNewline(textarea), 200);
    },
    scheduleSend(sendMessage: () => void, delayMs = 80): void {
      if (!enabled) {
        sendMessage();
        return;
      }
      if (pendingSendTimer) clearTimeout(pendingSendTimer);
      pendingSendTimer = window.setTimeout(() => {
        pendingSendTimer = null;
        log('mobile-enter', { action: 'sendMessage' });
        sendMessage();
      }, delayMs);
    },
  };
}
