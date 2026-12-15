import { TOOL_GROUP_THRESHOLD } from '../../constants';
import { scrollToBottom } from './scrollbar';
import { clearStreamingPlaceholder, getStreamingBubble, getStreamingContentTail } from './streaming';
import { createAskQuestionSegmentElement } from './ask-user-question';
import { createToolCallElement, createToolGroupElement, refreshToolGroupSummary, updateToolCallElement } from './tool-elements';
import type { ToolCallSegment } from './types';
import { isImageGenerationKind } from '../../shared/generated-images';

export function appendToolCall(
  toolUseId: string,
  name: string,
  input: unknown,
  done: boolean,
  kind: string | null = null,
  meta: unknown = null,
): void {
  const bubble = getStreamingBubble();
  if (!(bubble instanceof HTMLElement)) return;
  clearStreamingPlaceholder(bubble);
  const metaEl = bubble.querySelector('.msg-meta-bar');
  const tool: ToolCallSegment = { id: toolUseId, name, input, kind, meta: (meta && typeof meta === 'object' ? meta as Record<string, unknown> : null), done };
  // 结构化提问工具在流式阶段直接以独立卡片呈现，不折叠进普通工具分组。
  const askCard = createAskQuestionSegmentElement(tool);
  if (askCard) {
    if (metaEl) bubble.insertBefore(askCard, metaEl);
    else bubble.appendChild(askCard);
    scrollToBottom();
    return;
  }
  const details = createToolCallElement(toolUseId, tool, done);
  const trailingCluster: Element[] = [];
  for (let node = isImageGenerationKind(kind) ? null : getStreamingContentTail(bubble); node; node = node.previousElementSibling) {
    // 生图卡片和提问卡片既不能被后续工具收进分组，也不能把前面的工具分组吞进自己。
    if (isImageGenerationKind((node as HTMLElement).dataset.toolKind) || (node as HTMLElement).dataset.askQuestionCard === '1') break;
    if (node.classList.contains('tool-call') || node.classList.contains('tool-group')) {
      trailingCluster.unshift(node);
      continue;
    }
    break;
  }
  const trailingGroup = trailingCluster.length === 1 && trailingCluster[0].classList.contains('tool-group')
    ? trailingCluster[0]
    : null;
  if (trailingGroup) {
    trailingGroup.querySelector('.tool-group-inner')?.appendChild(details);
    refreshToolGroupSummary(trailingGroup);
  } else if (trailingCluster.length + 1 >= TOOL_GROUP_THRESHOLD) {
    const group = createToolGroupElement([]);
    if (trailingCluster[0]) bubble.insertBefore(group, trailingCluster[0]);
    else if (metaEl) bubble.insertBefore(group, metaEl);
    else bubble.appendChild(group);
    const inner = group.querySelector('.tool-group-inner');
    trailingCluster.forEach((child) => inner?.appendChild(child));
    inner?.appendChild(details);
    refreshToolGroupSummary(group);
  } else {
    if (metaEl) bubble.insertBefore(details, metaEl);
    else bubble.appendChild(details);
  }
  scrollToBottom();
}

export function updateToolCall(toolUseId: string, result: unknown): void {
  updateToolCallElement(toolUseId, result);
}
