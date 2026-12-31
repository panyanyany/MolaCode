import { QueryClient } from '@tanstack/query-core';
import type { SkillBinding, SkillItem, SkillList, SkillUsageUpdate } from '../shared/skill-menu';
import { applySkillUsage } from '../shared/skill-ranking';
import { SkillReferenceError, resolveSkillReferences, inspectSkillDraft, isSkillAgent } from '../shared/skill-references';
import { waitForWsEvent } from '../ws/events';
import { isMobileInputMode } from './composer-focus';

type SkillSession = { sessionId: string | null; agent: string; cwd?: string | null };
type Reply = SkillList & SkillSession & { requestId: string; error?: string };
let sequence = 0;

interface Options {
  input: HTMLTextAreaElement;
  context(): SkillSession;
  connected(): boolean;
  send(packet: unknown): void;
  notify(message: string): void;
  choose(query: string): void;
}

/** 输入区持有当前会话的可编辑技能引用。切换身份时废弃尚未完成的查询。 */
export function createSkillDraft(options: Options) {
  const { input } = options;
  let selected: SkillBinding[] = [];
  // 仅驻留当前工作区，关闭面板或完成发送后仍可同步读取。身份切换时整体清空。
  const catalog = new QueryClient({ defaultOptions: { queries: {
    retry: false, networkMode: 'always', gcTime: Infinity,
  } } });
  let repair: { start: number; end: number } | undefined;
  let previous = input.value;
  let revision = 0;
  let scope = new AbortController();

  /** 完成发送或点击停止时，只取消待发预检。菜单目录可以继续在后台刷新。 */
  function resetInput(bindings?: SkillBinding[]) {
    revision++;
    scope.abort();
    if (bindings) {
      // 拒绝后回填原草稿，需要还原发送时去掉的前导空白偏移。
      const offset = input.value.length - input.value.trimStart().length;
      selected = bindings.map(({ id, start, end }) => ({ id, start: start + offset, end: end + offset }));
      previous = input.value;
    } else sync();
    repair = undefined;
    scope = new AbortController();
  }

  /** 切换身份或拒绝后，旧目录和在途响应均不能用于新草稿。 */
  function reset(bindings?: SkillBinding[]) {
    catalog.clear();
    resetInput(bindings);
  }

  /** 菜单刷新、预取和手打校验共用同一套回执身份检查。 */
  async function query(signal: AbortSignal): Promise<SkillList> {
    const { sessionId, agent, cwd } = options.context();
    const requestId = 'skills-' + ++sequence;
    if (!sessionId) return { items: [], unsupported: '请先进入会话。' };
    if (!options.connected()) throw new Error('连接断开，请重连后重试。');
    const reply = await waitForWsEvent('session_skills', {
      signal, timeoutMs: 30_000,
      predicate: (value: Reply) => value?.requestId === requestId && value.sessionId === sessionId && value.agent === agent,
      send: () => options.send({ type: 'get_session_skills', requestId, sessionId, agent }),
    }) as Reply;
    const current = options.context();
    if (signal.aborted || current.sessionId !== sessionId || current.agent !== agent || current.cwd !== cwd) throw new Error('会话已切换。');
    if (reply.error || !Array.isArray(reply.items)) throw new Error(reply.error || '技能读取失败，请重试。');
    const { items, partial, warning, unsupported, scoredAt, scoreTtlMs } = reply;
    return { items, partial, warning, unsupported, scoredAt, scoreTtlMs };
  }

  // 请求只带会话和 Agent。浏览器的工作目录仅用于隔离内存查询。
  const menuKey = () => ['session-skills', options.context()] as const;
  const menuQuery = () => ({
    queryKey: menuKey(), queryFn: ({ signal }: { signal: AbortSignal }) => query(signal),
  });
  const cached = () => options.connected() ? catalog.getQueryData<SkillList>(menuKey()) : undefined;

  /** 完整目录五分钟内直接复用。用户主动刷新和故障重试不受有效期限制。 */
  function load(force = false) {
    const state = catalog.getQueryState<SkillList>(menuKey());
    // 手动刷新尚未完成时重开，先展示缓存，仍要等待同一个在途请求返回新目录。
    const reuse = !force && options.connected() && state?.status === 'success'
      && state.fetchStatus === 'idle' && !state.data.partial && !state.data.warning;
    // 分数整体衰减不能扣除单条过期记录，到期后下一次打开就后台核对。
    const staleTime = reuse ? Math.min(5 * 60_000, state.data.scoreTtlMs ?? Infinity) : 0;
    return catalog.fetchQuery({ ...menuQuery(), staleTime });
  }

  /** 计次通知只更新分数，保留目录原始读取时间，避免频繁使用导致缓存永不过期。 */
  function updateUsage(update: SkillUsageUpdate) {
    const key = menuKey();
    const state = catalog.getQueryState<SkillList>(key);
    if (!state?.data?.items.length) return;
    // 统计故障恢复时需要全量分数，不能用一条增量覆盖降级状态。
    if (state.data.warning) return;
    if (!update.warning && !state.data.items.some(item => update.scores[item.id])) return;
    // setQueryData 会把失败改为成功。已失败的目录必须保持过期，重开时继续重试。
    const updatedAt = state.status === 'error' ? 0 : state.dataUpdatedAt;
    catalog.setQueryData(key, applySkillUsage(state.data, update), { updatedAt });
  }

  /** 预取与打开共用在途请求。若用户已先打开过菜单，不再追加一次预取。 */
  function prefetch() {
    const { sessionId, agent } = options.context();
    if (!sessionId || !isSkillAgent(agent) || !options.connected() || catalog.getQueryState(menuKey())) return;
    return catalog.prefetchQuery(menuQuery());
  }

  /** 对照新旧文本，保留编辑区间外的引用。以光标为界，避免同名连续引用互换来源。 */
  function sync() {
    const next = input.value;
    if (previous === next) return;
    revision++;
    repair = undefined;
    const delta = next.length - previous.length;
    let start = 0;
    let end = next.length;
    // 粘贴在相同引用之前时，光标落在新文本之后，公共前缀不能跨过插入点。
    const prefixLimit = input.selectionStart - Math.max(0, delta);
    while (start < prefixLimit && previous[start] === next[start]) start++;
    while (end > start && end - delta > start && previous[end - delta - 1] === next[end - 1]) end--;
    rebase(start, end - delta);
  }

  /** 旧区间内改过的引用重新解析，区间后的来源按实际增量平移。 */
  function rebase(start: number, oldEnd: number) {
    const next = input.value;
    const delta = next.length - previous.length;
    selected = selected.filter(binding => {
      if (binding.start >= oldEnd) {
        binding.start += delta;
        binding.end += delta;
      } else if (binding.end > start) return false;
      return true;
    });
    previous = next;
  }
  input.addEventListener('input', sync);

  /** 仅插入引用，触发输入框原有的自适应高度与保存按钮更新。 */
  function select(item: SkillItem, inline?: { start: number; end: number }) {
    const shouldRestoreFocus = !inline || !isMobileInputMode() || document.activeElement === input;
    sync();
    revision++;
    const at = inline?.start ?? input.selectionStart;
    const replace = repair?.start === at && repair.end === input.selectionEnd;
    const end = inline?.end ?? (replace ? input.selectionEnd : at);
    repair = undefined;
    const left = !inline && !replace && at && !/\s/.test(input.value[at - 1]) ? ' ' : '';
    // 行内补全保留右侧标点；点号/冒号后紧跟名称字符时先分隔，避免 $ 引用词元吞掉后缀。
    const next = input.value[end] || '';
    const punctuation = /[，、。；：？！,;:!?.]/.test(next);
    // 斜杠引用只有位于消息开头时，冒号才可能扩展为命令名。
    const suffix = input.value.slice(end);
    const inlineSuffix = inline && (item.reference.startsWith('$')
      ? /^[.:][\p{L}\p{N}_+-]/u.test(suffix)
      : !input.value.slice(0, at).trim() && /^:[\w-]+(?=\s|$)/.test(suffix));
    const right = replace || /\s/.test(next) || (inline && punctuation && !inlineSuffix) ? '' : ' ';
    input.setRangeText(left + item.reference + right, at, end, 'end');
    // 菜单插入已知确切区间，即使新旧文字完全相同也不能按公共前缀推断位置。
    rebase(at, end);
    const start = at + left.length;
    selected.push({ id: item.id, start, end: start + item.reference.length });
    input.dispatchEvent(new Event('input', { bubbles: true }));
    if (shouldRestoreFocus) input.focus();
  }

  /** 普通消息和追加在清空输入框之前，共用去首尾空白后的最终引用位置。 */
  async function prepareSend(ready: (bindings?: SkillBinding[]) => void) {
    sync();
    const raw = input.value;
    const { sessionId, agent } = options.context();
    const attempt = ++revision;
    const expired = () => attempt !== revision || input.value !== raw
      || options.context().sessionId !== sessionId || options.context().agent !== agent;
    const offset = raw.length - raw.trimStart().length;
    const bound = selected.map(({ id, start, end }) => ({ id, start: start - offset, end: end - offset }));
    const text = raw.trim();
    const { bindings, manual } = inspectSkillDraft(text, agent, bound);
    if (!bindings.length && !manual) return ready();
    let resolved: SkillBinding[];
    const existing = manual ? undefined : cached();
    let directory: SkillList | undefined;
    try {
      directory = existing ?? await query(scope.signal);
      resolved = resolveSkillReferences(text, agent, directory.items, bindings);
    } catch (error) {
      if (expired()) return;
      options.notify(error instanceof Error ? error.message : '技能读取失败，请重试。');
      if (error instanceof SkillReferenceError && error.end > error.start) {
        // 废弃旧的在途查询。刚刚预检过的完整目录可立即用于消歧，避免再次下载。
        catalog.clear();
        if (!existing && directory) catalog.setQueryData(menuKey(), directory);
        repair = { start: error.start + offset, end: error.end + offset };
        input.setSelectionRange(repair.start, repair.end);
        options.choose(raw.slice(repair.start + 1, repair.end));
      }
      return;
    }
    if (!expired()) ready(resolved.length ? resolved : undefined);
  }

  return { load, cached, prefetch, updateUsage, reset, resetInput, clearCatalog: () => catalog.clear(), select, prepareSend };
}
