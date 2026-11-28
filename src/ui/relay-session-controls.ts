import { decodeRelaySessionResult, type RelaySessionAction } from '../ws/relay-events';
interface RelayContext { sessionId: string | null; agent: string; cwd?: string | null }
interface MenuItem { label: string; action: () => void; disabled?: boolean; danger?: boolean }
interface RelayControlsOptions {
  getContext(): RelayContext;
  send(message: unknown): void;
  showMenu(anchor: HTMLElement, items: MenuItem[]): void;
  prompt(message: string, initial?: string): string | null;
  notify(message: string): void;
  showSummary?(message: string): void;
  openSession(id: string): void;
  subscribeContext?(listener: () => void): () => void;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// 顶部只增加现有样式按钮，所有动作复用现有菜单，不拦截 Agent 原生命令。
export function setupRelaySessionControls(options: RelayControlsOptions) {
  // 没有聊天工具栏的页面不安装组件，也不订阅或发起会话读取。
  const toolbar = document.querySelector('.chat-toolbar');
  if (!toolbar) return;
  const button = document.createElement('button');
  button.type = 'button'; button.className = 'chat-toolbar-btn';
  button.setAttribute('aria-label', '中转沙箱会话操作');
  toolbar.appendChild(button);
  const pending = new Map<string, { action: RelaySessionAction; sessionId: string; timer: ReturnType<typeof setTimeout> }>();
  let view: { sessionId: string; relaySessionId?: string; status?: Record<string, any> } | undefined;
  let contextKey = '';
  function render() {
    const context = options.getContext(); button.hidden = context.agent !== 'relay';
    const status = view?.sessionId === context.sessionId ? view.status : undefined;
    const phase = status?.state?.phase;
    const label = phase === 'busy' ? '运行中' : phase === 'interrupted' ? '已停止·待审'
      : status?.review?.pending ? '待审' : status?.review ? '已审查' : '会话';
    button.textContent = `沙箱·${label}`;
    button.title = `中转沙箱：${label}${view?.relaySessionId ? `\n会话 ID：${view.relaySessionId}` : ''}`;
  }
  function request(action: RelaySessionAction, extra: Record<string, unknown> = {}) {
    const context = options.getContext();
    if (context.agent !== 'relay' || !context.sessionId) {
      options.notify('请先在项目中新建或打开中转沙箱会话'); return;
    }
    if ([...pending.values()].some(item => item.sessionId === context.sessionId && item.action === action)) return;
    // 打开映射后，旧状态应答不应覆盖新会话状态；不重放任何执行动作。
    if (action === 'open') for (const [id, entry] of pending) {
      if (entry.sessionId === context.sessionId && ['status', 'events'].includes(entry.action)) {
        clearTimeout(entry.timer); pending.delete(id);
      }
    }
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => {
      pending.delete(requestId); options.notify('中转沙箱请求未收到应答；后台不会因此自动停止或重放任务'); render();
    }, action === 'review' || action === 'retry' ? 650000 : action === 'stop' ? 180000 : 15000);
    pending.set(requestId, { action, sessionId: context.sessionId, timer });
    try { options.send({ type: 'relay_session_action', action, sessionId: context.sessionId, requestId, ...extra }); }
    catch (error) { clearTimeout(timer); pending.delete(requestId); options.notify(String(error)); }
    render();
  }
  function inputId(action: 'open' | 'retry') {
    const reports = view?.status?.review?.reports || [];
    const latest = reports[reports.length - 1];
    const initial = action === 'retry' && latest?.execution?.status === 'incomplete' ? latest?.evidence?.id : '';
    const value = options.prompt(action === 'open' ? '输入中转沙箱会话 ID（与当前项目一致）' : '输入需要补审的固定证据 ID', initial);
    if (value === null) return;
    const id = value.trim(); if (!uuid.test(id)) { options.notify('请输入有效的 UUID'); return; }
    request(action, action === 'open' ? { relaySessionId: id } : { evidenceId: id });
  }
  button.addEventListener('click', () => {
    const context = options.getContext();
    const status = view?.sessionId === context.sessionId ? view.status : undefined;
    const busy = status?.state?.phase === 'busy';
    const reviewing = [...pending.values()].some(item => item.sessionId === context.sessionId && ['review', 'retry'].includes(item.action));
    options.showMenu(button, [
      { label: '打开已有沙箱会话', action: () => inputId('open') },
      ...(view?.relaySessionId ? [{ label: `会话 ID：${view.relaySessionId}`, disabled: true, action() {} }] : []),
      { label: '刷新状态与历史', action: () => { request('status'); request('events'); } },
      { label: '独立审查当前证据', disabled: busy || reviewing, action: () => request('review') },
      { label: '补审固定证据', disabled: busy || reviewing, action: () => inputId('retry') },
      { label: '停止沙箱会话', danger: true, disabled: reviewing, action: () => request('stop') },
    ]);
  });
  function syncContext() {
    const context = options.getContext(), next = `${context.agent}:${context.sessionId || ''}`;
    if (next !== contextKey) { contextKey = next; view = undefined; render(); if (context.agent === 'relay' && context.sessionId) request('status'); }
  }
  const unsubscribe = options.subscribeContext?.(syncContext);
  render(); syncContext();
  return {
    handleResult(message: unknown) {
      const msg = decodeRelaySessionResult(message); if (!msg) return;
      const entry = pending.get(msg.requestId);
      if (!entry || entry.sessionId !== msg.sessionId || entry.action !== msg.action) return;
      clearTimeout(entry.timer); pending.delete(msg.requestId);
      if (options.getContext().sessionId !== msg.sessionId) return;
      if (msg.type === 'relay_session_error') { options.notify(msg.message!); render(); return; }
      const result = msg.result!;
      view = { sessionId: msg.sessionId, relaySessionId: msg.relaySessionId || view?.relaySessionId,
        status: ['open', 'status'].includes(msg.action) ? result : view?.status };
      if (['open', 'events'].includes(msg.action)) options.openSession(msg.sessionId);
      if (msg.action === 'open') request('events');
      if (msg.action === 'events' && result.gap) options.notify('部分历史已轮转，显示当前保留记录');
      if (msg.action === 'review' || msg.action === 'retry') {
        options.showSummary?.(String(result.summary || '审查已返回，请查看报告状态')); request('status');
      }
      if (msg.action === 'stop') { options.notify('沙箱会话已停止；代码与审计证据保留，尚未自动审查'); request('status'); }
      render();
    },
    refresh() { if (options.getContext().agent === 'relay') request('status'); },
    dispose() { unsubscribe?.(); for (const entry of pending.values()) clearTimeout(entry.timer); pending.clear(); button.remove(); },
  };
}
