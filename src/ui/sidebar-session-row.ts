import { send } from '../ws/connection';
import { normalizeAgent, invalidateSessionCache, getLastSessionForAgent, getAgentSessionStorageKey } from '../session/cache';
import { sessionState } from '../state';
import { AGENT_LABELS } from '../constants';
import { timeAgo } from '../utils';
import { logComposerFocusDebug } from './session-debug';

/** 会话行只读取显示与动作需要的字段，不持有完整会话快照。 */
interface SidebarSession {
  id: string; title?: string; agent?: string; hasUnread?: boolean; isRunning?: boolean; flagged?: boolean; updated?: string;
}

const SESSION_FLAG_ICON_MARKUP =
  '<svg class="session-item-flag-icon" width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">'
  + '<path d="M3.5 2a.75.75 0 0 1 .75.75v11.5a.75.75 0 0 1-1.5 0V2.75A.75.75 0 0 1 3.5 2Z"/>'
  + '<path d="M4 2.5h9.2L11.1 6.25 13.2 10H4V2.5Z"/>'
  + '</svg>';

/** 行交互只依赖侧边栏提供的动作，不反向依赖分组、编辑控制器或手势实现。 */
interface SessionRowActions {
  getSelectedAgent: () => string;
  getSkipDeleteConfirm: () => boolean;
  resetChatView: (agent: string) => void;
  showDeleteConfirm: (agent: string, confirm: () => void) => void;
  openSession: (id: string, options: { focusComposer: boolean; closeSidebarOnApply: boolean }) => void;
  prefetchSession?: (id: string) => void;
  startRename: (row: HTMLElement, session: SidebarSession) => void;
  exportSession: (sessionId: string, title?: string) => void;
  showMenu: (anchor: HTMLElement, items: { label: string; danger?: boolean; action: () => void }[]) => void;
}

/** 统一维护会话行的可访问标签，避免标题编辑控制器解析样式类重复拼接规则。 */
export function syncSessionRowAriaLabel(row: HTMLElement, title?: string): void {
  const isFlagged = row.dataset?.flagged === '1';
  row.setAttribute('aria-label', `会话: ${title || 'Untitled'}${isFlagged ? '（已标记）' : ''}`);
}

/** 生成会话行；保留原有显示与操作，只将事件归属集中在同一模块。 */
export function createSessionRow(s: SidebarSession, loadedMessageCount: number | null, actions: SessionRowActions): HTMLElement {
  const showUnread = !!(s.hasUnread && s.id !== sessionState.currentSessionId);
  const isFlagged = Boolean(s.flagged);
  const item = document.createElement('div');
  item.className = `session-item${s.id === sessionState.currentSessionId ? ' active' : ''}${showUnread ? ' has-unread' : ''}${s.isRunning ? ' is-running' : ''}${isFlagged ? ' is-flagged' : ''}`;
  item.dataset.id = s.id;
  item.dataset.flagged = isFlagged ? '1' : '0';
  item.setAttribute('tabindex', '0');
  item.setAttribute('role', 'button');
  syncSessionRowAriaLabel(item, s.title);

  const leading = document.createElement('span');
  leading.className = 'session-item-leading';
  leading.setAttribute('aria-hidden', 'true');

  const marker = document.createElement('span');
  marker.className = 'session-item-marker';
  leading.appendChild(marker);

  // Agent icon
  const agentIcon = document.createElement('span');
  agentIcon.className = 'session-item-agent-icon';
  const agentType = normalizeAgent(s.agent);
  agentIcon.dataset.agent = agentType;
  agentIcon.title = `Agent: ${AGENT_LABELS[agentType] || agentType}`;

  const content = document.createElement('div');
  content.className = 'session-item-content';

  const title = document.createElement('span');
  title.className = 'session-item-title';
  title.textContent = s.title || 'Untitled';
  title.title = s.title || 'Untitled';

  const right = document.createElement('div');
  right.className = 'session-item-right';

  const updatedTime = document.createElement('span');
  updatedTime.className = 'session-item-updated';
  const updatedTimeText = document.createElement('span');
  updatedTimeText.className = 'session-item-updated-time';
  updatedTimeText.textContent = timeAgo(s.updated, { compact: true }) || '';
  const messageCountText = document.createElement('span');
  messageCountText.className = 'session-item-updated-count';
  messageCountText.textContent = loadedMessageCount === null ? '—' : `${loadedMessageCount}`;
  updatedTime.title = s.updated ? new Date(s.updated).toLocaleString('en-US') : '';
  updatedTime.appendChild(updatedTimeText);
  updatedTime.appendChild(messageCountText);
  right.appendChild(updatedTime);

  const editBtn = document.createElement('button');
  editBtn.className = 'session-item-btn edit';
  editBtn.title = '重命名';
  editBtn.type = 'button';
  editBtn.setAttribute('aria-label', '重命名会话');
  editBtn.textContent = '✎';
  right.appendChild(editBtn);

  const deleteBtn = document.createElement('button');
  deleteBtn.className = 'session-item-btn delete';
  deleteBtn.title = '删除';
  deleteBtn.type = 'button';
  deleteBtn.setAttribute('aria-label', '删除会话');
  deleteBtn.textContent = '×';
  right.appendChild(deleteBtn);

  const moreBtn = document.createElement('button');
  moreBtn.className = 'session-item-btn session-item-more-btn';
  moreBtn.title = '更多操作';
  moreBtn.type = 'button';
  moreBtn.setAttribute('aria-label', '更多操作');
  moreBtn.textContent = '⋯';
  moreBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const doDelete = () => {
      const sessionAgent = normalizeAgent(s.agent);
      if (getLastSessionForAgent(sessionAgent) === s.id) localStorage.removeItem(getAgentSessionStorageKey(sessionAgent));
      if (localStorage.getItem('webcoding-session') === s.id) localStorage.removeItem('webcoding-session');
      invalidateSessionCache(s.id);
      send({ type: 'delete_session', sessionId: s.id });
      const selectedAgent = actions.getSelectedAgent() || 'claude';
      if (s.id === sessionState.currentSessionId) actions.resetChatView(selectedAgent);
    };
    actions.showMenu(moreBtn, [
      {
        label: isFlagged ? '⚑ 取消标记' : '⚑ 标记',
        action: () => send({ type: 'set_session_flagged', sessionId: s.id, flagged: !isFlagged }),
      },
      { label: '✎ 重命名', action: () => actions.startRename(item, s) },
      { label: '⇩ 导出', action: () => actions.exportSession(s.id, s.title || 'Untitled') },
      { label: '× 删除', danger: true, action: () => { if (actions.getSkipDeleteConfirm()) doDelete(); else actions.showDeleteConfirm(s.agent, doDelete); } },
    ]);
  });
  right.appendChild(moreBtn);

  if (isFlagged) {
    const flagBadge = document.createElement('span');
    flagBadge.className = 'session-item-flag';
    flagBadge.title = '已标记';
    flagBadge.setAttribute('aria-hidden', 'true');
    flagBadge.innerHTML = SESSION_FLAG_ICON_MARKUP;
    content.appendChild(flagBadge);
  }
  content.appendChild(title);
  content.appendChild(right);

  item.appendChild(leading);
  item.appendChild(agentIcon);
  item.appendChild(content);

  item.addEventListener('click', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    // 编辑框内点击用于定位光标；不能沿用会话行的导航行为抢走编辑焦点。
    if (target?.closest('.session-item-edit-input')) return;
    const actionBtn = target?.closest('button') || null;
    if (actionBtn?.classList.contains('delete')) {
      e.stopPropagation();
      const doDelete = () => {
        const sessionAgent = normalizeAgent(s.agent);
        if (getLastSessionForAgent(sessionAgent) === s.id) {
          localStorage.removeItem(getAgentSessionStorageKey(sessionAgent));
        }
        if (localStorage.getItem('webcoding-session') === s.id) localStorage.removeItem('webcoding-session');
        invalidateSessionCache(s.id);
        send({ type: 'delete_session', sessionId: s.id });
        const selectedAgent = actions.getSelectedAgent() || 'claude';
        if (s.id === sessionState.currentSessionId) {
          actions.resetChatView(selectedAgent);
        }
      };
      if (actions.getSkipDeleteConfirm()) {
        doDelete();
      } else {
        actions.showDeleteConfirm(s.agent, doDelete);
      }
      return;
    }
    if (actionBtn?.classList.contains('edit')) {
      e.stopPropagation();
      actions.startRename(item, s);
      return;
    }
    logComposerFocusDebug('sidebar:click-open-session', {
      sessionId: s.id,
      currentSessionId: sessionState.currentSessionId || null,
      targetTag: target?.tagName || null,
    });
    actions.openSession(s.id, { focusComposer: true, closeSidebarOnApply: true });
  });

  item.addEventListener('keydown', (e) => {
    // 错误示范：不核对事件来源，会吞掉重命名输入框的空格，并把子按钮按键误作打开会话。
    if (e.target !== item) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      logComposerFocusDebug('sidebar:keyboard-open-session', {
        sessionId: s.id,
        currentSessionId: sessionState.currentSessionId || null,
        key: e.key,
      });
      actions.openSession(s.id, { focusComposer: true, closeSidebarOnApply: true });
    }
  });

  // 桌面端悬停短暂停留（120 ms 防抖）或键盘聚焦时触发单条意图预取，避免鼠标快速划过列表触发无效请求。
  if (actions.prefetchSession) {
    let hoverTimer: ReturnType<typeof setTimeout> | null = null;
    const cancelHover = () => {
      if (hoverTimer !== null) {
        clearTimeout(hoverTimer);
        hoverTimer = null;
      }
    };
    item.addEventListener('pointerenter', (e) => {
      if (e.pointerType === 'touch') return;
      cancelHover();
      hoverTimer = setTimeout(() => {
        hoverTimer = null;
        actions.prefetchSession?.(s.id);
      }, 120);
    });
    item.addEventListener('pointerleave', cancelHover);
    item.addEventListener('focus', () => actions.prefetchSession?.(s.id));
  }

  return item;
}

