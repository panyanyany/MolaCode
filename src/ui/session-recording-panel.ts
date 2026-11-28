import type { SessionRecorder } from '../diagnostics/session-recorder';
import type { createClientActions } from '../diagnostics/client-actions';

type Runtime = { recorder: Pick<SessionRecorder, 'getStatus' | 'subscribe' | 'exportSample' | 'clear'>;
  actions: Pick<ReturnType<typeof createClientActions>, 'getState' | 'subscribe'> };

/** 独立录制区只读取现有运行时，不因打开调试面板启动数据库或连接。 */
export function createSessionRecordingPanel(host: HTMLElement, options: { getRuntime: () => Runtime | null }) {
  const section = document.createElement('section'); section.id = 'session-recording-panel'; section.className = 'session-debug-log-row';
  const title = document.createElement('strong'); title.textContent = '会话通信录制';
  const status = document.createElement('div'); status.id = 'session-recording-status'; status.setAttribute('role', 'status');
  const calls = document.createElement('div'); calls.id = 'session-recording-calls'; calls.style.whiteSpace = 'pre-line';
  const notice = document.createElement('div'); notice.id = 'session-recording-notice'; notice.setAttribute('aria-live', 'polite');
  const hint = document.createElement('div'); hint.textContent = '本机最近10分钟，最多50 MiB；包含消息原文，旧片段会被淘汰。';
  const exportButton = document.createElement('button'); exportButton.id = 'session-recording-export'; exportButton.type = 'button'; exportButton.textContent = '导出录制 JSON'; exportButton.className = 'session-debug-action';
  const clearButton = document.createElement('button'); clearButton.id = 'session-recording-clear'; clearButton.type = 'button'; clearButton.textContent = '清空本机录制'; clearButton.className = 'session-debug-action';
  for (const child of [title, status, hint, calls, exportButton, clearButton, notice]) section.appendChild(child);
  host.appendChild(section);
  let runtime: Runtime | null = null, open = false, disposed = false, busy = false;
  let timer: ReturnType<typeof setTimeout> | undefined, message = '', unsubscribers: (() => void)[] = [];
  const cancelTimer = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; };
  const unbind = () => { cancelTimer(); for (const unsubscribe of unsubscribers) unsubscribe(); unsubscribers = []; runtime = null; };

  /** 高频录制事件只合并刷新摘要，不重绘已有日志或枚举数据库全部正文。 */
  function schedule() {
    if (!open || disposed || timer !== undefined) return;
    timer = setTimeout(() => { timer = undefined; render(); }, 250);
  }
  function bind() {
    const current = options.getRuntime();
    if (current === runtime) return;
    unbind(); runtime = current;
    if (runtime) unsubscribers = [runtime.recorder.subscribe(schedule), runtime.actions.subscribe(schedule)];
  }
  function render() {
    if (!open || disposed) return;
    bind(); const state = runtime?.recorder.getStatus(), actionState = runtime?.actions.getState();
    status.textContent = !state ? '录制未就绪' : `${state.recording ? '录制中' : '录制未开启'} · 待保存 ${(state.queuedBytes / 1024 / 1024).toFixed(2)} MiB${state.incomplete.length ? ` · 有${state.incomplete.length}类缺口` : ''}${state.error ? ` · 保存/读取错误：${state.error}` : ''}`;
    const labels = { running: '执行中', completed: '已完成', failed: '失败', cancelled: '已取消' };
    calls.textContent = actionState ? [`诊断页面：${actionState.targetId ?? (actionState.connected ? '注册中' : '离线')}${actionState.error ? ` · ${actionState.error}` : ''}`,
      ...actionState.recentCalls.slice(0, 3).map(call => `${call.method}：${labels[call.status]}${call.error ? `（${call.error}）` : ''}`)].join('\n') : '';
    exportButton.disabled = clearButton.disabled = busy || !state?.recording;
    notice.textContent = message;
  }
  /** 只有本地按钮可清空当前身份的录制；远程动作白名单没有清空能力。 */
  async function perform(action: 'export' | 'clear') {
    if (!runtime || busy) return;
    const captured = runtime; busy = true; message = action === 'export' ? '正在导出…' : '正在清空…'; render();
    try {
      if (action === 'clear') { await captured.recorder.clear(); message = '已清空本机录制'; }
      else {
        const sample = await captured.recorder.exportSample();
        if (disposed || captured !== runtime) return;
        const url = URL.createObjectURL(new Blob([JSON.stringify(sample)], { type: 'application/json' }));
        const anchor = document.createElement('a'); anchor.href = url; anchor.download = `session-recording-${Date.now()}.json`;
        try { document.body.appendChild(anchor); anchor.click(); }
        finally { anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 0); }
        message = sample.incomplete.length ? `已导出不完整样本（${sample.incomplete.length}类缺口），不能作为完整回放通过。` : '已导出录制 JSON';
      }
    } catch (error) {
      message = error instanceof Error && /no recording segments/.test(error.message) ? '暂无录制片段' : action === 'export' ? '导出失败，请查看录制状态。' : '清空失败，请查看录制状态。';
    } finally { busy = false; render(); }
  }
  exportButton.addEventListener('click', () => { void perform('export'); });
  clearButton.addEventListener('click', () => { void perform('clear'); });
  return {
    setOpen(value: boolean) { if (open === value) return; open = value; section.hidden = !value; if (value) render(); else unbind(); },
    refresh() { if (open) { bind(); schedule(); } },
    dispose() { disposed = true; open = false; unbind(); section.remove(); },
  };
}
