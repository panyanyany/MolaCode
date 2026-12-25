// 输入区「运行中」按钮显隐的唯一渲染入口。
// 背景：侧边栏读权威 isRunning，输入区却读本地 composeState.isGenerating，
// 两个真源会让「侧边栏显示运行中、输入框却没有停止按钮」。
// 这里把发送/停止按钮的显隐收敛成由权威运行态决定；本地生成态不得再各自开关按钮。

import { canQueueWhileRunning } from '../../shared/followup-queue';
import { sessionState } from '../../state';
import { getAbortBtn, getSendBtn } from './dom';

/**
 * 按权威运行态渲染输入区按钮。
 * - 运行中：支持追加或排队的交互式 Agent 保留发送按钮与停止按钮共存；中转沙箱隐藏发送。
 * - 空闲：显示发送、隐藏停止。
 * 调用方只传「会话是否运行中」，不要再各自比较 agent 或本地的 isGenerating。
 */
export function renderComposerRunState(running: boolean): void {
  const sendBtn = getSendBtn();
  const abortBtn = getAbortBtn();
  const canSendWhileRunning = canQueueWhileRunning(sessionState.currentAgent);
  if (running) {
    if (sendBtn) sendBtn.hidden = !canSendWhileRunning;
    if (abortBtn) abortBtn.hidden = false;
    return;
  }
  if (sendBtn) sendBtn.hidden = false;
  if (abortBtn) abortBtn.hidden = true;
}
