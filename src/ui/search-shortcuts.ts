/** 只接管当前平台可取消的精确组合键，输入法和已消费的按键继续沿用原行为。 */
export function searchShortcut(event: KeyboardEvent, mac: boolean) {
  const primaryOnly = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!event.cancelable || event.defaultPrevented || event.isComposing || event.keyCode === 229
    || event.altKey || event.shiftKey || !primaryOnly) return null;
  switch (event.key.toLowerCase()) {
    case 'k': return 'project';
    case 'p': return 'quick';
    default: return null;
  }
}

/** 键位文案和辅助技术提示使用同一平台判断。 */
export function describeSearchShortcut(button: HTMLElement, label: string, key: 'P' | 'K') {
  const mac = isMac();
  button.setAttribute('aria-keyshortcuts', (mac ? 'Meta+' : 'Control+') + key);
  button.title = label + ' (' + (mac ? '⌘' : 'Ctrl+') + key + ')';
  return button.title;
}

function isMac() {
  return /Mac|iPhone|iPad/.test(navigator.platform);
}

type SearchBindings = {
  setProjectSearch: (open: boolean) => void;
  focusProject: (id: string) => void;
  preparePanels: (quick: boolean) => void;
  setQuickSearch: (open: boolean) => void;
  showSidebar: () => void;
  hideSidebar: () => void;
};

type FocusOrigin = {
  element: HTMLElement | null;
  projectId?: string;
  sessionId?: string;
  controlSelector?: string;
};

const VISIBLE_MODAL_SELECTOR = 'dialog[open], .modal-overlay, .settings-overlay, .force-change-overlay, [aria-modal="true"]';

/** 可见对话框和实际固定定位的文件/Git 面板会挡住搜索操作。 */
function hasBlockingOverlay(): boolean {
  if (Array.from(document.querySelectorAll(VISIBLE_MODAL_SELECTOR)).some(panel => panel.getClientRects().length)) {
    return true;
  }
  return ['file-workspace', 'git-panel'].some(id => {
    const panel = document.getElementById(id);
    return !!panel && panel.getClientRects().length > 0 && getComputedStyle(panel).position === 'fixed';
  });
}

/** 两个入口共用焦点、方向键和退出行为，筛选及确认仍由各模块负责。 */
export function setupSearchShortcuts(actions: SearchBindings) {
  const project = document.getElementById('project-search-input') as HTMLInputElement;
  const quick = document.getElementById('quick-message-search') as HTMLInputElement;
  const composer = document.getElementById('msg-input');
  const sidebar = document.getElementById('sidebar');
  const quickPanel = document.getElementById('quick-message-panel');
  const sidebarToolbar = document.getElementById('sidebar-toolbar');
  const quickToggle = document.getElementById('quick-message-toggle');
  const mac = isMac();
  let previousOrigin: FocusOrigin | null = null;
  let openedSidebar = false;
  let confirmed = false;

  function captureOrigin(target: HTMLElement | null): FocusOrigin {
    const group = target?.closest<HTMLElement>('.project-group');
    const session = target?.closest<HTMLElement>('.session-item[data-id]');
    // 会话行的运行状态、标题和未读样式会变化，行本身只按会话 ID 定位。
    const classes = target === session ? '.session-item'
      : target ? Array.from(target.classList).map(name => `.${CSS.escape(name)}`).join('') : '';
    const label = target?.matches('.project-group-btn') ? target.getAttribute('aria-label') : null;
    return {
      element: target,
      projectId: group?.dataset.projectId,
      sessionId: session?.dataset.id,
      controlSelector: target && classes ? classes + (label ? `[aria-label="${CSS.escape(label)}"]` : '') : undefined,
    };
  }

  function restoreOrigin(origin: FocusOrigin | null) {
    const original = origin?.element;
    if (original?.isConnected && !original.hidden && !original.matches(':disabled')) {
      original.focus({ preventScroll: true });
      return;
    }
    const rowId = origin?.sessionId || origin?.projectId;
    if (origin?.controlSelector && rowId) {
      const row = origin.sessionId
        ? document.querySelector<HTMLElement>(`.session-item[data-id="${CSS.escape(rowId)}"]`)
        : document.querySelector<HTMLElement>(`.project-group[data-project-id="${CSS.escape(rowId)}"]`);
      const control = row?.matches(origin.controlSelector) ? row : row?.querySelector<HTMLElement>(origin.controlSelector);
      if (control && !control.hidden && !control.matches(':disabled')) {
        control.focus({ preventScroll: true });
        return;
      }
    }
    const fallback = document.getElementById('sidebar-search-toggle');
    fallback?.focus({ preventScroll: true });
  }

  function cancel(input: HTMLInputElement) {
    if (input === project) {
      actions.setProjectSearch(false);
    } else actions.setQuickSearch(false);
    if (openedSidebar) actions.hideSidebar();
    restoreOrigin(previousOrigin);
    previousOrigin = null;
    openedSidebar = false;
  }

  // 按钮打开的搜索返回该按钮，手动关闭后不再复用旧焦点或侧栏状态。
  for (const toggle of [document.getElementById('sidebar-search-toggle'), quickToggle]) {
    toggle.addEventListener('click', () => {
      previousOrigin = toggle.getAttribute('aria-expanded') === 'true' ? null : captureOrigin(toggle);
      openedSidebar = false;
    }, true);
  }

  // 确认后焦点会移到聊天框或项目按钮。同一次长按不能再发送草稿或折叠项目。
  document.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    if (!event.repeat) confirmed = false;
    if (confirmed) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);

  /** 在搜索框聚焦期间跟踪列表重绘，用业务 ID 保持选项，避免发送错误条目。 */
  function bindResults(input: HTMLInputElement, list: HTMLElement, selector: string, choose: (row: HTMLElement) => void) {
    let selected = '';
    let current: HTMLElement | undefined;
    let selectedSignature = '';
    let selectFirstWhenEmpty = true;
    const rows = () => Array.from(list.querySelectorAll<HTMLElement>(selector));
    const signature = (row: HTMLElement) => row.dataset.quickId
      ? `${row.title}\u0000${row.classList.contains('immediate-send')}`
      : '';
    function highlight(row?: HTMLElement) {
      if (current === row) return;
      current?.classList.remove('search-result-active');
      current?.removeAttribute('id');
      current = row;
      selected = row?.dataset.projectId || row?.dataset.quickId || '';
      selectedSignature = row ? signature(row) : '';
      if (!row) {
        input.removeAttribute('aria-activedescendant');
        return;
      }
      row.id = input.id + '-active';
      row.classList.add('search-result-active');
      input.setAttribute('aria-activedescendant', row.id);
      row.scrollIntoView({ block: 'nearest' });
    }
    function refresh() {
      const items = rows();
      const existing = selected ? items.find(item => (item.dataset.projectId || item.dataset.quickId) === selected) : undefined;
      if (existing && signature(existing) === selectedSignature) {
        highlight(existing);
      } else if (selected) {
        // 被动刷新删除或改变当前消息时清空选择，避免回车落到另一条红色消息。
        highlight();
        selectFirstWhenEmpty = false;
      } else if (selectFirstWhenEmpty) {
        highlight(items[0]);
        selectFirstWhenEmpty = false;
      } else {
        highlight();
      }
    }
    function activate() {
      selected = '';
      selectFirstWhenEmpty = true;
      refresh();
    }
    const redraw = new MutationObserver(refresh);
    input.setAttribute('aria-controls', list.id);
    input.addEventListener('focus', event => {
      // 手动点击搜索框时，以本次入口代替上一次快捷键留下的焦点。
      if (event.relatedTarget instanceof HTMLElement && event.relatedTarget.id.endsWith('-toggle')) {
        if (!previousOrigin) previousOrigin = captureOrigin(event.relatedTarget);
        activate();
      }
      redraw.observe(list, { childList: true });
      refresh();
    });
    input.addEventListener('blur', () => {
      redraw.disconnect();
      highlight();
    });
    // 过滤会同步替换列表，随后由同一观察器选中新的首项。
    input.addEventListener('input', () => { selected = ''; selectFirstWhenEmpty = true; }, true);
    input.addEventListener('keydown', event => {
      if (event.isComposing || event.keyCode === 229) {
        event.stopPropagation();
        return;
      }
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey
        || !['Escape', 'Enter', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') {
        cancel(input);
      } else if (event.key === 'Enter') {
        if (hasBlockingOverlay()) return;
        if (!event.repeat && current && list.contains(current)) {
          confirmed = true;
          choose(current);
          // 发送检查拒绝时仍停留在搜索面板，保留 Esc 的返回目标。
          if (input === project || quickPanel.hidden) {
            previousOrigin = null;
            openedSidebar = false;
          }
        }
      } else {
        const items = rows();
        const index = current ? items.indexOf(current) : -1;
        if (items.length) {
          const next = index < 0
            ? (event.key === 'ArrowDown' ? 0 : items.length - 1)
            : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
          highlight(items[next]);
          selectFirstWhenEmpty = false;
        }
      }
    });
    return activate;
  }

  describeSearchShortcut(quickToggle, '快捷消息', 'P');
  const activateProject = bindResults(project, document.getElementById('session-list'), '.project-group-header', row => {
    const id = row.dataset.projectId;
    actions.setProjectSearch(false);
    actions.focusProject(id);
  });
  const activateQuick = bindResults(quick, document.getElementById('quick-message-list'), '.quick-message-chip', row => row.click());

  // 搜索面板内 Tab 到任意控件后按 Esc，仍统一关闭搜索并恢复最初焦点。
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || !event.cancelable
      || !(event.target instanceof HTMLElement)) return;
    const inQuickPanel = !!quickPanel && !quickPanel.hidden && quickPanel.contains(event.target);
    const inProjectPanel = !!sidebarToolbar?.classList.contains('is-searching') && !!sidebarToolbar.contains(event.target);
    if (!inQuickPanel && !inProjectPanel) return;
    if (hasBlockingOverlay()) return;
    event.preventDefault();
    event.stopPropagation();
    cancel(inQuickPanel ? quick : project);
  }, true);

  document.addEventListener('keydown', event => {
    const key = searchShortcut(event, mac);
    if (!key || document.getElementById('app')?.hidden) return;
    // 用量对话框常驻在隐藏的父容器里，只有实际显示的弹窗可以拦截快捷键。
    if (hasBlockingOverlay()) return;
    const target = event.target;
    if (target instanceof HTMLElement && target !== project && target !== quick && target !== composer
      && (target.isContentEditable || target.closest('input, textarea, select, .cm-editor, [role="textbox"]'))) return;
    const destination = key === 'project' ? project : quick;
    if (event.repeat || target === destination) {
      if (document.activeElement === destination) event.preventDefault();
      return;
    }
    // 从项目搜索切换到快捷消息时，中途可能短暂聚焦侧栏按钮。
    const switching = target instanceof Node
      && (!!quickPanel && !quickPanel.hidden && quickPanel.contains(target)
        || !!sidebarToolbar?.classList.contains('is-searching') && !!sidebarToolbar.contains(target));
    if (!switching) {
      openedSidebar = false;
      previousOrigin = captureOrigin(target instanceof HTMLElement ? target : null);
    }
    actions.preparePanels(key === 'quick');
    if (key === 'project') {
      if (window.matchMedia('(max-width: 768px), (pointer: coarse)').matches && !sidebar.classList.contains('open')) {
        actions.showSidebar();
        openedSidebar = true;
      }
      actions.setProjectSearch(true);
      activateProject();
    } else {
      if (!project.hidden) actions.setProjectSearch(false);
      if (sidebar.classList.contains('open')) actions.hideSidebar();
      actions.setQuickSearch(true);
      quick.focus({ preventScroll: true });
      activateQuick();
    }
    if (document.activeElement === destination) {
      event.preventDefault();
    }
  });
}
