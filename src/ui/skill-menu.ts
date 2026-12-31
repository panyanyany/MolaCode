import type { SkillItem, SkillList } from '../shared/skill-menu';
import { bindInlineSkills, type InlineSkill } from './skill-inline';
import { rankSkillMatches } from '../shared/skill-ranking';

type SkillMenuOptions = {
  panel: HTMLElement;
  button: HTMLButtonElement;
  cached?(): SkillList | undefined;
  load(force?: boolean): Promise<SkillList>;
  select(item: SkillItem, token?: InlineSkill): void;
  input?: HTMLTextAreaElement;
  enabled?(): boolean;
};

const scopes = { all: '全部', system: '系统', project: '本项目' } as const;
type Scope = keyof typeof scopes;

/** 面板只选择来源明确的技能，草稿编辑和消息发送由输入区负责。 */
export function createSkillMenuController({ panel, button, cached, load, select, input, enabled }: SkillMenuOptions) {
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = '') => {
    const element = panel.ownerDocument.createElement(tag);
    element.className = cls;
    element.textContent = text;
    return element;
  };
  const search = make('input', 'skill-search');
  search.type = 'search';
  search.placeholder = '搜索技能名称或描述';
  search.setAttribute('role', 'combobox');
  search.setAttribute('aria-label', '搜索技能');
  search.setAttribute('aria-autocomplete', 'list');
  search.setAttribute('aria-controls', 'skill-results');
  const filters = make('div', 'skill-filters');
  const list = make('div', 'skill-results');
  list.id = 'skill-results';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', '技能列表');
  let scope: Scope = 'all';
  const count = make('span', 'skill-count');
  const status = make('div', 'skill-status');
  status.setAttribute('role', 'status');
  const retry = make('button', 'skill-filter', '重试');
  retry.type = 'button';
  const reload = make('button', 'skill-filter', '刷新');
  reload.type = 'button';
  reload.setAttribute('aria-label', '刷新技能列表');
  for (const control of [retry, reload]) {
    control.addEventListener('click', () => { focusSearch(); void refresh(true); });
  }
  let data: SkillList | undefined;
  let visible: SkillItem[] = [];
  let refreshError = '';

  let inline: InlineSkill | undefined;
  let binding: ReturnType<typeof bindInlineSkills> | undefined;
  /** 复用工具栏互斥逻辑，普通菜单仍使用自己的搜索框。 */
  function setupInline(beforeOpen: () => void) {
    if (!input || !enabled) return;
    binding = bindInlineSkills(input, panel, {
      enabled, close: closePanel, key: handleKey,
      open(token) {
        beforeOpen();
        inline = token;
        input.setAttribute('aria-controls', list.id);
        input.setAttribute('aria-autocomplete', 'list');
        void open(token.query, true);
      },
      update(token) {
        inline = token;
        search.value = token.query;
        render();
      },
    });
  }

  let generation = 0;
  let active = 0;
  const tabs = (Object.keys(scopes) as Scope[]).map(key => {
    const tab = make('button', 'skill-filter', scopes[key]);
    tab.type = 'button';
    tab.addEventListener('click', () => { scope = key; render(); focusSearch(); });
    filters.append(tab);
    return { key, tab };
  });
  filters.append(count, reload);
  panel.replaceChildren(search, filters, status, list);
  search.addEventListener('input', () => render());

  /** 键盘焦点留在搜索框，读屏通过活动项获知当前选择。 */
  function highlight(index: number) {
    list.children[active]?.setAttribute('aria-selected', 'false');
    active = index;
    const field = inline && input ? input : search;
    const option = list.children[active];
    if (option) {
      option.setAttribute('aria-selected', 'true');
      field.setAttribute('aria-activedescendant', option.id);
    } else field.removeAttribute('aria-activedescendant');
  }

  function handleKey(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closePanel();
      button.focus({ preventScroll: true });
      return;
    }
    if ((event.currentTarget !== search && event.currentTarget !== input) || !['Enter', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const length = list.children.length;
    if (!length) return;
    if (event.key === 'Enter') (list.children[active] as HTMLElement).click();
    else {
      highlight((active + (event.key === 'ArrowDown' ? 1 : -1) + length) % length);
      list.children[active].scrollIntoView({ block: 'nearest' });
    }
  }
  search.addEventListener('keydown', handleKey);
  panel.addEventListener('keydown', handleKey);

  function closePanel() {
    binding?.clear();
    if (inline) {
      input?.removeAttribute('aria-controls');
      input?.removeAttribute('aria-autocomplete');
      input?.removeAttribute('aria-activedescendant');
      inline = undefined;
    }
    ++generation;
    data = undefined;
    visible = [];
    list.replaceChildren();
    panel.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    search.setAttribute('aria-expanded', 'false');
  }

  /** 只用文本节点和 mark 构建命中片段，避免将目录内容当作 HTML。 */
  function labelWithMatches(tag: 'strong' | 'span', cls: string, text: string, hits: number[]) {
    const el = make(tag, cls);
    if (!hits.length) el.textContent = text;
    else {
      let start = 0;
      const endOf = (offset: number) => offset + ((text.codePointAt(offset) ?? 0) > 0xffff ? 2 : 1);
      for (let i = 0; i < hits.length; i++) {
        const from = hits[i];
        let end = endOf(from);
        while (hits[i + 1] === end) {
          i++;
          end = endOf(hits[i]);
        }
        el.append(text.slice(start, from), make('mark', 'search-match', text.slice(from, end)));
        start = end;
      }
      el.append(text.slice(start));
    }
    return el;
  }

  /** 仅用纯文本展示 Agent 返回的名称和描述。 */
  function render(background = false) {
    for (const { key, tab } of tabs) tab.setAttribute('aria-pressed', String(key === scope));
    if (!data) return;
    const ranked = rankSkillMatches(data.items, search.value, scope, !!inline);
    const matches = ranked.map(match => match.item);
    count.textContent = data.items.length ? matches.length + ' 项' : '';
    const empty = data.unsupported || (!data.items.length ? '暂无可用技能' : !matches.length ? '无匹配的技能' : '');
    status.replaceChildren();
    status.textContent = [refreshError || data.warning, data.partial && '部分技能读取失败', empty].filter(Boolean).join(' · ');
    if (data.partial || refreshError) status.append(retry);

    // 时间衰减会改变分数。可见内容和顺序不变时，保留现有节点与正在进行的点击。
    if (background && matches.length === visible.length && matches.every((item, index) => {
      const old = visible[index];
      return item.id === old.id && item.source === old.source && item.description === old.description;
    })) return;
    const selectedId = background ? visible[active]?.id : undefined;
    const scroll = background ? list.scrollTop : 0;
    visible = matches;
    list.replaceChildren(...ranked.map(({ item, namePositions, descriptionPositions }, i) => {
      const option = make('div', 'skill-option');
      option.id = 'skill-option-' + i;
      option.setAttribute('role', 'option');
      const label = scopes[item.scope];
      const source = item.source && item.source !== label ? label + ' · ' + item.source : label;
      option.append(labelWithMatches('strong', 'skill-name', item.name, inline ? namePositions : []), make('span', 'skill-source', source));
      if (item.description) option.append(labelWithMatches('span', 'skill-description', item.description, inline ? descriptionPositions : []));
      option.title = [item.name, source, item.description].join('\n');
      option.addEventListener('click', () => {
        if (list.children[i] !== option) return;
        if (inline && !binding?.valid()) return closePanel();
        const token = inline;
        closePanel();
        select(item, token);
      });
      return option;
    }));
    highlight(selectedId ? Math.max(0, matches.findIndex(item => item.id === selectedId)) : 0);
    list.scrollTop = scroll;
  }

  /** 重试保留搜索和筛选条件。读取故障与通道不支持分别处理。 */
  async function refresh(force = false) {
    const request = ++generation;
    reload.disabled = true;
    retry.disabled = true;
    const background = !!data;
    const wasError = !!refreshError;
    refreshError = '';
    if (!data) {
      count.textContent = '';
      list.replaceChildren();
      highlight(0);
      status.replaceChildren();
      status.textContent = '正在读取技能…';
      render();
    }
    try {
      const result = await load(force);
      if (request !== generation || (result === data && !wasError)) return;
      data = result;
    } catch (error) {
      if (request !== generation) return;
      const message = error instanceof Error && error.message || '技能读取失败';
      if (data) {
        refreshError = '刷新失败，正在显示上次的列表';
      } else {
        status.textContent = message;
        status.append(retry);
        return;
      }
    } finally {
      if (request === generation) reload.disabled = retry.disabled = false;
    }
    render(background);
  }

  function focusSearch() {
    if (!inline && !globalThis.matchMedia?.('(pointer: coarse)').matches) search.focus({ preventScroll: true });
  }

  async function open(query = '', fromInput = false) {
    if (!fromInput) closePanel();
    search.hidden = fromInput;
    panel.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    search.setAttribute('aria-expanded', 'true');
    scope = 'all';
    search.value = query;
    // 首次有预取结果或再次打开时，搜索和点选均不依赖本次网络往返。
    data = cached?.();
    refreshError = '';
    if (data) render();
    focusSearch();
    await refresh();
  }

  return { open, closePanel, setupInline, isPanelOpen: () => !panel.hidden };
}
