import {
  compareSearchMatches,
  findSearchMatch,
  renderSearchText,
  searchHighlightRanges,
  type SearchHighlightRange,
  type SearchMatch,
} from './search-match';
import {
  DEFAULT_QUICK_MESSAGE_GROUP_ID,
  DEFAULT_QUICK_MESSAGE_GROUP_NAME,
  QuickMessageConfig,
  QuickMessageGroup,
  QuickMessageItem,
  createQuickMessageId,
  getNextQuickMessageGroupOrder,
  getNextQuickMessageOrder,
  normalizeQuickMessageConfig,
  normalizeQuickMessageText,
  serializeQuickMessageConfig,
  importQuickMessageConfig,
  QuickMessageImportError,
} from './quick-message-schema';
import { copyText } from './chat/clipboard';
import { createToolbarItemActionMenu } from './toolbar-item-actions';
import { QUICK_MESSAGE_SAVE_VERSION } from '../shared/quick-message-protocol';

type QuickMessagesControllerOptions = {
  storageKey: string;
  limit: number;
  getAuthToken: () => string | null;
  send: (payload: any) => void;
  showToast: (message: string) => void;
  panel: HTMLElement | null;
  list: HTMLElement | null;
  search?: HTMLInputElement;
  toggle: HTMLElement | null;
  saveButton: HTMLButtonElement | null;
  groupTabs: HTMLElement | null;
  addGroupButton: HTMLButtonElement | null;
  exportButton: HTMLButtonElement | null;
  importButton: HTMLButtonElement | null;
  importInput: HTMLInputElement | null;
  input: HTMLTextAreaElement;
  autoResize: () => void;
  sendMessage: () => void;
  canSendImmediately?: () => boolean;
};

const ACTIVE_GROUP_STORAGE_KEY = 'webcoding-quick-message-active-group';
const QUICK_MESSAGE_EXPORT_VERSION = 1;

function getLocalDateString(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// 下载文本文件，统一处理临时 URL 的创建和释放。
function downloadTextFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function loadQuickMessageConfig(storageKey: string, limit: number): QuickMessageConfig {
  try {
    const parsed = JSON.parse(localStorage.getItem(storageKey) || '[]');
    return normalizeQuickMessageConfig(parsed, limit);
  } catch {
    return { groups: [], items: [] };
  }
}

function getStoredActiveGroupId(): string {
  try {
    return localStorage.getItem(ACTIVE_GROUP_STORAGE_KEY) || DEFAULT_QUICK_MESSAGE_GROUP_ID;
  } catch {
    return DEFAULT_QUICK_MESSAGE_GROUP_ID;
  }
}

function storeActiveGroupId(groupId: string): void {
  try {
    localStorage.setItem(ACTIVE_GROUP_STORAGE_KEY, groupId || DEFAULT_QUICK_MESSAGE_GROUP_ID);
  } catch {}
}

function hasExplicitQuickMessageConfigPayload(payload: any): boolean {
  return Array.isArray(payload)
    || Array.isArray(payload?.items)
    || Array.isArray(payload?.groups);
}

/** 单次全文匹配同时决定可见性和预览位置；空查询仍只显示当前分组。 */
export function getQuickMessageSearchResult(
  item: { text: string; groupId: string | null },
  group: string | null,
  normalizedQuery: string,
): { preview: string; match?: SearchMatch; ranges?: SearchHighlightRange[] } | null {
  if (!normalizedQuery) {
    if ((item.groupId || null) !== group) return null;
    return { preview: item.text.slice(0, 50) + (item.text.length > 50 ? '…' : '') };
  }

  const hit = findSearchMatch(item.text, normalizedQuery);
  if (!hit) return null;
  // 省略号也占一个字符。把原文位置移到预览中，并避免在代理对中间裁切。
  let start = Math.max(0, hit.start - 12);
  if (/[\uDC00-\uDFFF]/.test(item.text.charAt(start))) start--;
  let end = Math.max(start + 50, hit.end);
  if (/[\uDC00-\uDFFF]/.test(item.text.charAt(end))) end++;
  end = Math.min(item.text.length, end);
  const prefix = start ? '…' : '';
  const shift = prefix.length - start;
  const preview = prefix + item.text.slice(start, end) + (end < item.text.length ? '…' : '');
  const ranges = searchHighlightRanges(item.text, normalizedQuery, { start, end })
    .map((range) => ({ start: range.start + shift, end: range.end + shift }));
  return {
    preview,
    match: { ...hit, start: hit.start + shift, end: hit.end + shift },
    ranges,
  };
}

export function createQuickMessagesController(options: QuickMessagesControllerOptions) {
  let config = loadQuickMessageConfig(options.storageKey, options.limit);
  let activeGroupId = getStoredActiveGroupId();
  let panelOpen = false;
  let loadedFromServer = false;
  let openItemMenuId: string | null = null;

  function persist() {
    const serialized = JSON.stringify(serializeQuickMessageConfig(config, options.limit));
    // 浏览器缓存写入失败时，页面仍可使用当前配置并同步服务端。
    try {
      localStorage.setItem(options.storageKey, serialized);
    } catch (error) {
      console.warn('[quick-messages] local cache write failed', error);
    }
  }

  // 导出当前规范化配置，保留分组、排序和立即发送状态。
  function exportConfig(): void {
    const payload = { version: QUICK_MESSAGE_EXPORT_VERSION, ...serializeQuickMessageConfig(config, options.limit) };
    downloadTextFile(
      `webcoding-quick-messages-${getLocalDateString()}.json`,
      `${JSON.stringify(payload, null, 2)}\n`,
    );
    options.showToast('快捷消息已导出为 JSON');
  }

  // 读取并严格校验单个 JSON 文件，校验失败时不改变现有配置。
  async function importConfigFile(file: File): Promise<void> {
    try {
      const payload = JSON.parse(await file.text());
      const result = importQuickMessageConfig(config, payload, options.limit);
      config = result.config;
      persist();
      render();
      syncToServer();
      const summary = `快捷消息导入完成：新增 ${result.addedItems} 条，新增 ${result.addedGroups} 个分组，重复跳过 ${result.skippedItems} 条`;
      options.showToast(result.limitedItems > 0
        ? `${summary}。已达 ${options.limit} 条上限，超限未导入 ${result.limitedItems} 条`
        : summary);
    } catch (error) {
      if (error instanceof QuickMessageImportError) {
        options.showToast(`快捷消息导入失败：${error.message}`);
        return;
      }
      console.error('[quick-messages] import failed', error);
      options.showToast('快捷消息导入失败：文件读取或格式解析异常');
    }
  }

  function syncToServer(syncOptions: any = {}) {
    if (!options.getAuthToken()) return;
    if (!syncOptions.force && !loadedFromServer) return;
    const next = serializeQuickMessageConfig(config, options.limit);
    options.send({ type: 'save_quick_messages', saveVersion: QUICK_MESSAGE_SAVE_VERSION, ...next });
  }

  function normalizeState(): void {
    config = normalizeQuickMessageConfig(config, options.limit);
    const groupExists = activeGroupId === DEFAULT_QUICK_MESSAGE_GROUP_ID
      || config.groups.some((group) => group.id === activeGroupId);
    if (!groupExists) activeGroupId = DEFAULT_QUICK_MESSAGE_GROUP_ID;
    if (openItemMenuId && !config.items.some((item) => item.id === openItemMenuId)) openItemMenuId = null;
    storeActiveGroupId(activeGroupId);
  }

  function setActiveGroup(groupId: string | null): void {
    activeGroupId = groupId || DEFAULT_QUICK_MESSAGE_GROUP_ID;
    normalizeState();
    render();
  }

  function getActiveGroupIdForItem(): string | null {
    return activeGroupId === DEFAULT_QUICK_MESSAGE_GROUP_ID ? null : activeGroupId;
  }

  function getGroupName(groupId: string | null): string {
    if (!groupId) return DEFAULT_QUICK_MESSAGE_GROUP_NAME;
    return config.groups.find((group) => group.id === groupId)?.name || DEFAULT_QUICK_MESSAGE_GROUP_NAME;
  }

  function promptGroupName(title: string, defaultValue = ''): string {
    return String(window.prompt(title, defaultValue) || '').trim().slice(0, 40);
  }

  function createGroup(): void {
    const name = promptGroupName('输入分组名称');
    if (!name) return;
    const group: QuickMessageGroup = {
      id: createQuickMessageId('grp'),
      name,
      order: getNextQuickMessageGroupOrder(config.groups),
    };
    config.groups = [...config.groups, group];
    activeGroupId = group.id;
    persist();
    render();
    syncToServer();
    options.showToast('已创建快捷消息分组');
  }

  function renameGroup(group: QuickMessageGroup): void {
    const name = promptGroupName('重命名分组', group.name);
    if (!name || name === group.name) return;
    config.groups = config.groups.map((entry) => entry.id === group.id ? { ...entry, name } : entry);
    persist();
    render();
    syncToServer();
    options.showToast('已重命名分组');
  }

  function deleteGroup(group: QuickMessageGroup): void {
    if (!window.confirm(`删除分组「${group.name}」？组内快捷消息将移动到未分组。`)) return;
    config.groups = config.groups.filter((entry) => entry.id !== group.id);
    config.items = config.items.map((item) => item.groupId === group.id ? { ...item, groupId: null } : item);
    if (activeGroupId === group.id) activeGroupId = DEFAULT_QUICK_MESSAGE_GROUP_ID;
    persist();
    render();
    syncToServer();
    options.showToast('已删除分组，消息已移动到未分组');
  }

  function moveItem(item: QuickMessageItem): void {
    const groups = [{ id: DEFAULT_QUICK_MESSAGE_GROUP_ID, name: DEFAULT_QUICK_MESSAGE_GROUP_NAME }, ...config.groups];
    const label = groups.map((group, index) => `${index + 1}. ${group.name}`).join('\n');
    const raw = window.prompt(`移动到哪个分组？\n${label}`, '1');
    const index = Number(raw) - 1;
    if (!Number.isInteger(index) || index < 0 || index >= groups.length) return;
    const targetGroupId = groups[index].id || null;
    config.items = config.items.map((entry) => entry.id === item.id
      ? { ...entry, groupId: targetGroupId, order: getNextQuickMessageOrder(config.items, targetGroupId) }
      : entry);
    persist();
    render();
    syncToServer();
    options.showToast(`已移动到${getGroupName(targetGroupId)}`);
  }

  function removeItem(item: QuickMessageItem): void {
    if (!window.confirm('删除这条快捷消息？')) return;
    config.items = config.items.filter((entry) => entry.id !== item.id);
    openItemMenuId = null;
    persist();
    render();
    syncToServer();
    options.showToast('已删除快捷消息');
  }

  function toggleImmediateSend(item: QuickMessageItem): void {
    const nextImmediateSend = item.immediateSend !== true;
    config.items = config.items.map((entry) => entry.id === item.id
      ? { ...entry, immediateSend: nextImmediateSend }
      : entry);
    openItemMenuId = null;
    persist();
    render();
    syncToServer();
    options.showToast(nextImmediateSend ? '已设为立即发送' : '已取消立即发送');
  }

  function copyItem(item: QuickMessageItem): void {
    openItemMenuId = null;
    render();
    copyText(item.text, () => options.showToast('已复制快捷消息'), () => options.showToast('复制失败'));
  }

  function applyItemAction(item: QuickMessageItem, action: string): void {
    if (action === 'copy') {
      copyItem(item);
    } else if (action === 'move') {
      openItemMenuId = null;
      moveItem(item);
    } else if (action === 'toggle-immediate') {
      toggleImmediateSend(item);
    } else if (action === 'remove') {
      removeItem(item);
    }
  }

  function renderTabs() {
    if (!options.groupTabs) return;
    options.groupTabs.innerHTML = '';
    const allGroups = [
      { id: DEFAULT_QUICK_MESSAGE_GROUP_ID, name: DEFAULT_QUICK_MESSAGE_GROUP_NAME, order: -1, isDefault: true },
      ...config.groups.map((group) => ({ ...group, isDefault: false })),
    ];
    for (const group of allGroups) {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = `quick-message-group-tab${activeGroupId === group.id ? ' active' : ''}`;
      tab.textContent = group.name;
      tab.title = group.name;
      tab.addEventListener('click', (event) => {
        event.stopPropagation();
        if (options.search) options.search.value = '';
        setActiveGroup(group.id);
      });
      options.groupTabs.appendChild(tab);

      if (!group.isDefault) {
        const menu = document.createElement('button');
        menu.type = 'button';
        menu.className = 'quick-message-group-menu';
        menu.textContent = '⋯';
        menu.title = '分组操作';
        menu.addEventListener('click', (event) => {
          event.stopPropagation();
          const action = window.prompt('输入操作编号：\n1. 重命名分组\n2. 删除分组', '1');
          if (action === '1') renameGroup(group);
          else if (action === '2') deleteGroup(group);
        });
        options.groupTabs.appendChild(menu);
      }
    }
  }

  function renderList() {
    if (!options.list) return;
    options.list.innerHTML = '';
    const currentGroupId = getActiveGroupIdForItem();
    const query = options.search?.value.trim().toLowerCase() || '';
    const visibleItems = config.items.flatMap((item) => {
      const result = getQuickMessageSearchResult(item, currentGroupId, query);
      return result ? [{ item, ...result }] : [];
    }).sort((a, b) => compareSearchMatches(a.match, b.match));
    if (visibleItems.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'quick-message-empty';
      empty.textContent = config.items.length === 0
        ? '还没有快捷消息。你可以保存当前输入，或在历史消息里点“加入快捷消息”。'
        : query ? '没有匹配的快捷消息。' : '当前分组还没有快捷消息。';
      options.list.appendChild(empty);
      return;
    }

    visibleItems.forEach(({ item, preview, ranges }) => {
      const row = document.createElement('div');
      row.className = 'quick-message-item';

      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `quick-message-chip${item.immediateSend ? ' immediate-send' : ''}`;
      chip.setAttribute('data-quick-id', item.id);
      renderSearchText(chip, preview, query, ranges);
      // 搜索时只补充分组名。立即发送由红底区分，读屏说明独立于正文。
      if (query) {
        const label = document.createElement('span');
        label.className = 'quick-message-result-label';
        label.textContent = getGroupName(item.groupId);
        chip.prepend(label);
      }
      chip.title = item.text;
      if (item.immediateSend) chip.setAttribute('aria-description', '立即发送');
      chip.addEventListener('click', () => {
        // 首页或加载中的发送会被拒绝，先检查再覆盖用户草稿和附件对应的输入状态。
        if (item.immediateSend && options.canSendImmediately && !options.canSendImmediately()) return;
        options.input.value = item.text;
        options.autoResize();
        if (item.immediateSend) {
          panelOpen = false;
          render();
          options.sendMessage();
          return;
        }
        options.input.focus();
        render();
      });

      // 列表项操作已抽取为通用工具栏能力，模型面板和快捷消息保持同一行为。
      const actionWrap = createToolbarItemActionMenu({
        item,
        itemId: item.id,
        open: openItemMenuId === item.id,
        buttonTitle: '快捷消息操作',
        actions: [
          { id: 'copy', label: '复制' },
          { id: 'move', label: '移动到分组' },
          { id: 'toggle-immediate', label: item.immediateSend ? '取消立即发送' : '设为立即发送' },
          { id: 'remove', label: '删除', danger: true },
        ],
        onToggle: (itemId) => {
          openItemMenuId = openItemMenuId === itemId ? null : itemId;
          render();
        },
        onAction: (actionItem, actionId) => applyItemAction(actionItem, actionId),
      });

      row.appendChild(chip);
      row.appendChild(actionWrap);
      options.list?.appendChild(row);
    });
  }

  // 输入变化只影响保存按钮，避免按键触发分组和消息行重建。
  function updateSaveButton() {
    if (options.saveButton) options.saveButton.disabled = !normalizeQuickMessageText(options.input.value);
  }

  function render() {
    normalizeState();
    if (!options.panel || !options.list || !options.toggle || !options.saveButton) return;
    options.panel.hidden = !panelOpen;
    options.toggle.setAttribute('aria-expanded', panelOpen ? 'true' : 'false');
    updateSaveButton();
    if (!panelOpen) {
      if (options.search) options.search.value = '';
      openItemMenuId = null;
      return;
    }
    renderTabs();
    renderList();
  }

  options.search?.addEventListener('input', () => {
    openItemMenuId = null;
    renderList();
  });
  options.addGroupButton?.addEventListener('click', () => createGroup());
  options.exportButton?.addEventListener('click', () => exportConfig());
  options.importButton?.addEventListener('click', () => options.importInput?.click());
  options.importInput?.addEventListener('change', () => {
    const file = options.importInput?.files?.[0];
    if (file) void importConfigFile(file);
    if (options.importInput) options.importInput.value = '';
  });

  return {
    render,
    updateSaveButton,
    has(text = '') {
      const normalized = normalizeQuickMessageText(text);
      return !!normalized && config.items.some((item) => item.text === normalized);
    },
    save(text = '', saveOptions: any = {}) {
      const normalized = normalizeQuickMessageText(text);
      if (!normalized) {
        if (!saveOptions.silent) options.showToast('没有可保存的内容');
        return false;
      }
      const existing = config.items.find((item) => item.text === normalized);
      // 达到上限时保留已有消息，仍允许移动或置顶已存在的消息。
      if (!existing && config.items.length >= options.limit) {
        options.showToast(`快捷消息已达 ${options.limit} 条上限，请删除一条后再添加`);
        return false;
      }
      const targetGroupId = saveOptions.source === 'history'
        ? existing?.groupId || null
        : getActiveGroupIdForItem();
      const nextOrder = getNextQuickMessageOrder(config.items, targetGroupId);
      if (existing) {
        config.items = config.items.map((item) => item.id === existing.id
          ? { ...item, groupId: targetGroupId, order: nextOrder }
          : item);
      } else {
        config.items = [
          { id: createQuickMessageId('qm'), text: normalized, groupId: targetGroupId, order: nextOrder, immediateSend: false },
          ...config.items,
        ];
      }
      persist();
      render();
      syncToServer();
      if (!saveOptions.silent) {
        options.showToast(existing
          ? (saveOptions.source === 'history' ? '已置顶到快捷消息' : '已移动到当前分组并置顶')
          : '已加入快捷消息');
      }
      return true;
    },
    setPanelOpen(open: boolean) {
      panelOpen = !!open;
      render();
    },
    isPanelOpen() {
      return panelOpen;
    },
    applyFromServer(payload: any = {}) {
      const normalized = normalizeQuickMessageConfig(payload, options.limit);
      loadedFromServer = true;
      if (!hasExplicitQuickMessageConfigPayload(payload) && normalized.items.length === 0 && config.items.length > 0) {
        syncToServer({ force: true });
        return;
      }
      config = normalized;
      persist();
      render();
    },
  };
}
