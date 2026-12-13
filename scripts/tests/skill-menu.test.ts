import assert from 'node:assert/strict';
import test from 'node:test';
import type { SkillItem, SkillList } from '../../src/shared/skill-menu';
import { createSkillMenuController } from '../../src/ui/skill-menu';

/** 只替换浏览器控件，按可访问角色和文本查找真实面板的输出。 */
class Control extends EventTarget {
  ownerDocument = { createElement: (tag: string) => new Control(tag) };
  children: Control[] = [];
  attrs = new Map<string, string>();
  hidden = false;
  value = '';
  textContent = '';
  focused = false;
  constructor(readonly tag = 'div') { super(); }
  setAttribute(key: string, value: string) { this.attrs.set(key, value); }
  removeAttribute(key: string) { this.attrs.delete(key); }
  focus() { this.focused = true; }
  scrollIntoView() {}
  append(...nodes: Control[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: Control[]) { this.children = nodes; }
  click() { this.dispatchEvent(new Event('click')); }
  find(role: string): Control[] {
    return this.children.flatMap(c => c.hidden ? []
      : [...((c.attrs.get('role') ?? c.tag) === role ? [c] : []), ...c.find(role)]);
  }
  get label(): string { return [this.textContent, ...this.children.map(c => c.label)].join(' '); }
}

const globalSkill: SkillItem = {
  id: 'a', scope: 'system', source: '个人', name: 'review', reference: '$review', description: '<img> Review',
};
const projectSkill: SkillItem = { ...globalSkill, id: 'b', scope: 'project', source: '仓库' };

function fixture(load: (force?: boolean) => Promise<SkillList> = async () => ({ items: [globalSkill, projectSkill] }),
  cached?: () => SkillList) {
  const panel = new Control();
  const selected: SkillItem[] = [];
  const menu = createSkillMenuController({
    panel: panel as unknown as HTMLElement,
    button: new Control('button') as unknown as HTMLButtonElement,
    load, cached, select: item => selected.push(item),
  });
  return { menu, panel, selected };
}

test('打开面板能辨别同名来源，按描述搜索并筛选本项目，选择后关闭且只回传选中项', async () => {
  const { menu, panel, selected } = fixture();
  await menu.open();
  const [search] = panel.find('combobox');
  assert.equal(search.focused, true);
  const names = panel.find('option').map(c => c.label);
  assert.match(names[0], /系统.*个人/);
  assert.match(names[1], /本项目.*仓库/);
  search.value = 'img';
  search.dispatchEvent(new Event('input'));
  panel.find('button').find(c => c.label === '本项目')!.click();
  const matches = panel.find('option');
  assert.equal(matches.length, 1);
  assert.match(matches[0].label, /<img>/);
  assert.deepEqual(selected, []);
  matches[0].click();
  assert.deepEqual(selected, [projectSkill]);
  assert.equal(menu.isPanelOpen(), false);
});

test('合成输入期间不选择或关闭，方向键切换后回车选中，Escape 单独关闭', async () => {
  const { menu, panel, selected } = fixture();
  await menu.open();
  const [search] = panel.find('combobox');
  const press = (key: string, isComposing = false) =>
    search.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key, isComposing }));
  press('Enter', true);
  press('Escape', true);
  assert.ok(menu.isPanelOpen());
  assert.deepEqual(selected, []);
  assert.equal(press('ArrowDown'), false);
  assert.equal(press('Enter'), false);
  assert.deepEqual(selected, [projectSkill]);
  await menu.open();
  assert.equal(press('Escape'), false);
  assert.equal(menu.isPanelOpen(), false);
});

test('加载中、读取失败和无匹配分别提示，重试保留检索并显示统计降级警告', async () => {
  let offline = true;
  const { menu, panel } = fixture(async () => {
    if (offline) throw new Error('读取失败');
    return { items: [globalSkill], warning: '排序暂不可用' };
  });
  const pending = menu.open('unknown');
  assert.match(panel.find('status')[0].label, /正在读取/);
  await pending;
  assert.match(panel.find('status')[0].label, /读取失败/);
  offline = false;
  panel.find('button').find(c => c.label === '重试')!.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(panel.find('combobox')[0].value, 'unknown');
  assert.match(panel.find('status')[0].label, /无匹配/);
  assert.match(panel.find('status')[0].label, /排序暂不可用/);
});

test('没有技能与当前通道不支持会给出不同提示，不显示重试', async () => {
  for (const unsupported of ['', '该通道不支持技能']) {
    const { menu, panel } = fixture(async () => ({ items: [], unsupported }));
    await menu.open();
    assert.ok(panel.find('status')[0].label.includes(unsupported || '暂无可用技能'));
    assert.ok(!panel.find('button').some(c => c.label === '重试'));
  }
});

test('关闭后再次打开，迟到的旧项目目录无法进入新菜单', async () => {
  const first = Promise.withResolvers<{ items: SkillItem[] }>();
  let calls = 0;
  const { menu, panel } = fixture(() => calls++ === 0 ? first.promise : Promise.resolve({ items: [globalSkill] }));
  const pending = menu.open();
  menu.closePanel();
  await menu.open();
  first.resolve({ items: [projectSkill] });
  await pending;
  assert.match(panel.find('option')[0].label, /系统/);
});

test('部分读取失败时仍可选取项目，重试后清除警告并保留搜索', async () => {
  let partial = true;
  const { menu, panel } = fixture(async () => ({ items: [projectSkill], partial }));
  await menu.open('review');
  assert.match(panel.find('status')[0].label, /部分技能/);
  assert.equal(panel.find('option').length, 1);
  partial = false;
  panel.find('button').find(c => c.label === '重试')!.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(panel.find('combobox')[0].value, 'review');
  assert.equal(panel.find('status')[0].label, '');
});

test('缓存同步展示，后台刷新分数不替换未改变的节点和键盘选择', async () => {
  const cached = { items: [globalSkill, projectSkill] };
  const fresh = Promise.withResolvers<SkillList>();
  const { menu, panel, selected } = fixture(() => fresh.promise, () => cached);
  const pending = menu.open();
  const [search] = panel.find('combobox');
  const options = panel.find('option');
  assert.equal(options.length, 2);
  assert.doesNotMatch(panel.label, /正在读取/);
  search.dispatchEvent(Object.assign(new Event('keydown'), { key: 'ArrowDown' }));
  fresh.resolve({ items: [{ ...globalSkill, score: 1 }, projectSkill] });
  await pending;
  assert.equal(panel.find('option')[1], options[1]);
  search.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter' }));
  assert.deepEqual(selected, [projectSkill]);
});

test('刷新失败仍保留缓存和筛选，重试后替换为实际目录', async () => {
  const cached = { items: [globalSkill, projectSkill] };
  const { menu, panel } = fixture(async force => {
    if (!force) throw new Error('超时');
    return { items: [globalSkill] };
  }, () => cached);
  await menu.open('review');
  panel.find('button').find(c => c.label === '本项目')!.click();
  assert.equal(panel.find('option').length, 1);
  assert.match(panel.label, /刷新失败/);
  panel.find('button').find(c => c.label === '重试')!.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(panel.find('option').length, 0);
  assert.match(panel.label, /无匹配/);
  assert.equal(panel.find('combobox')[0].value, 'review');
});

test('键盘移回第一项后刷新重排，回车仍选择原来的同名来源', async () => {
  const fresh = Promise.withResolvers<SkillList>();
  const { menu, panel, selected } = fixture(() => fresh.promise, () => ({ items: [globalSkill, projectSkill] }));
  const pending = menu.open();
  const [search] = panel.find('combobox');
  const press = (key: string) => search.dispatchEvent(Object.assign(new Event('keydown'), { key }));
  press('ArrowDown');
  press('ArrowUp');
  fresh.resolve({ items: [globalSkill, { ...projectSkill, score: 2 }] });
  await pending;
  press('Enter');
  assert.deepEqual(selected, [globalSkill]);
});
