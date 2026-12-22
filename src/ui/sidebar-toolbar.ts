import { describeSearchShortcut } from './search-shortcuts';
import { getSidebarSortMode, SIDEBAR_SORT_STORAGE_KEY, type SidebarSortMode } from './sidebar-ordering';

type MenuItem = { label: string; action: () => void };

/** 搜索展开状态只属于工具栏；收起时同步清空查询，避免隐形过滤。 */
export function setupSidebarToolbar(options: {
  onSearchChange: (query: string) => void;
  onSortChange: () => void;
  showMenu: (anchor: HTMLElement, items: MenuItem[]) => void;
}) {
  const toolbar = document.getElementById('sidebar-toolbar')!;
  const toggle = document.getElementById('sidebar-search-toggle')!;
  const input = document.getElementById('project-search-input') as HTMLInputElement;
  const settings = document.getElementById('sidebar-settings-btn')!;
  const actions = document.getElementById('sidebar-toolbar-actions')!;
  const title = describeSearchShortcut(toggle, '搜索项目', 'K');
  /** 点击图标和 Escape 共用同一收起路径与焦点恢复规则。 */
  const setSearching = (expanded: boolean) => {
    input.hidden = !expanded;
    actions.hidden = expanded;
    toolbar.classList.toggle('is-searching', expanded);
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.setAttribute('aria-label', expanded ? '收起项目搜索' : '搜索项目');
    toggle.title = expanded ? '收起项目搜索' : title;
    if (expanded) input.focus();
    else {
      input.value = '';
      options.onSearchChange('');
      toggle.focus();
    }
  };
  toggle.addEventListener('click', () => setSearching(input.hidden));
  input.addEventListener('input', () => options.onSearchChange(input.value));
  // 作为无 search-shortcuts 装配环境的兼容兜底；正常页面由共享入口在捕获阶段先处理。
  toolbar.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    setSearching(false);
  });
  settings.addEventListener('click', (event) => {
    event.stopPropagation();
    const mode = getSidebarSortMode();
    const item = (value: SidebarSortMode, label: string): MenuItem => ({
      label: `${mode === value ? '✓ ' : ''}${label}`,
      action: () => {
        localStorage.setItem(SIDEBAR_SORT_STORAGE_KEY, value);
        options.onSortChange();
      },
    });
    options.showMenu(settings, [item('default', '默认排序'), item('updated', '按更新时间排序（最新在前）')]);
  });
  // 同一浏览器多标签页同步偏好；搜索状态和关键词不跨页面传播。
  window.addEventListener('storage', (event) => {
    if (event.key === SIDEBAR_SORT_STORAGE_KEY || event.key === null) options.onSortChange();
  });
  return setSearching;
}
