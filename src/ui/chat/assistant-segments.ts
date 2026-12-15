import { TOOL_GROUP_THRESHOLD } from '../../constants';
import {
  isAskQuestionToolSegment,
  isDuplicateAskQuestionFallbackText,
  normalizeAskQuestionList,
} from '../../shared/ask-question-tool';
import { isImageGenerationKind } from '../../shared/generated-images';
import { questionHistorySegmentSchema } from '../../shared/question-history';
import { toolKind } from './tool-model';
import { createAssistantMetaBar } from '../message-meta-bar';
import { appendMessageAttachments } from './attachments';
import { copyText } from './clipboard';
import { createAskQuestionSegmentElement } from './ask-user-question';
import { createTextSegmentElement } from './message-element';
import { createRuntimeActivityElement } from '../runtime-activity';
import { createQuestionHistoryElement } from '../user-input-card';
import { createToolCallElement, createToolGroupElement } from './tool-elements';
import { nextLocalId } from './context';
import type { AssistantSegment, ChatMessage, DisplaySegment, RuntimeActivitySegment, TextSegment, ToolCallSegment } from './types';

function isToolCallSegment(segment: AssistantSegment | DisplaySegment): segment is ToolCallSegment & { type: 'tool_call' } {
  return segment.type === 'tool_call';
}

function asDone(done: boolean | undefined): boolean {
  return done !== false;
}

function isTextSegment(segment: AssistantSegment | DisplaySegment): segment is TextSegment {
  return segment.type === 'text';
}

function isRuntimeActivitySegment(segment: AssistantSegment | DisplaySegment): segment is RuntimeActivitySegment {
  return segment.type === 'runtime_activity';
}

function createProcessSegmentElement(text: string): HTMLDivElement {
  return createTextSegmentElement(text, { phase: 'process' });
}

function annotateMessageSegmentPhases(segments: DisplaySegment[]): DisplaySegment[] {
  const list = Array.isArray(segments) ? segments.map((segment) => ({ ...segment })) : [];
  let finalTextIndex = -1;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const segment = list[index];
    if (isTextSegment(segment) && String(segment.text || '').trim()) {
      finalTextIndex = index;
      break;
    }
  }
  // 收尾问题（含结构化提问工具）属于回复正文，其前面的结论也应保持可见。
  const conclusionTextIndex = finalTextIndex !== -1
    && !list.slice(finalTextIndex + 1).some((segment) => segment && segment.type !== 'text'
      && !(segment.type === 'question_history' && segment.mode === 'closing')
      && !isAskQuestionToolSegment(segment))
    ? finalTextIndex
    : -1;
  return list.map((segment, index) => {
    if (!isTextSegment(segment)) return segment;
    if (segment.phase === 'process' || segment.phase === 'final') return segment;
    return {
      ...segment,
      phase: conclusionTextIndex !== -1 && index === conclusionTextIndex ? 'final' : 'process',
    };
  });
}

function collapseToolSegmentsForDisplay(segments: DisplaySegment[]): DisplaySegment[] {
  const source = Array.isArray(segments) ? segments.filter(Boolean) : [];
  const collapsed: DisplaySegment[] = [];
  let toolRun: Array<ToolCallSegment & { type: 'tool_call' }> = [];

  function flushToolRun(): void {
    if (toolRun.length === 0) return;
    if (toolRun.length >= TOOL_GROUP_THRESHOLD) {
      collapsed.push({
        type: 'tool_group',
        items: toolRun.map((tool) => ({ ...tool, done: asDone(tool.done) })),
      });
    } else {
      collapsed.push(...toolRun.map((tool) => ({ ...tool, done: asDone(tool.done) })));
    }
    toolRun = [];
  }

  source.forEach((segment) => {
    if (isToolCallSegment(segment) && !isImageGenerationKind(toolKind(segment)) && !isAskQuestionToolSegment(segment)) {
      toolRun.push(segment);
      return;
    }
    flushToolRun();
    collapsed.push(segment);
  });

  flushToolRun();
  return collapsed;
}

export function normalizeSegmentsForDisplay(segments: AssistantSegment[]): DisplaySegment[] {
  const normalized = (Array.isArray(segments) ? segments : [])
    .filter(Boolean)
    .map((segment): DisplaySegment | null => {
      if (segment.type === 'question_history') {
        // 流式和历史都使用公开分段白名单，拒绝携带秘密原文的非法记录。
        const validated = questionHistorySegmentSchema.safeParse(segment);
        return validated.success ? validated.data : null;
      }
      if (segment.type === 'tool_call') {
        return {
          ...segment,
          type: 'tool_call',
          done: asDone(segment.done),
        };
      }
      if (isRuntimeActivitySegment(segment)) {
        return {
          ...segment,
          type: 'runtime_activity',
        };
      }
      const text = isTextSegment(segment) && typeof segment.text === 'string' ? segment.text : '';
      const phase = isTextSegment(segment) && segment.phase === 'process' ? 'process' : isTextSegment(segment) && segment.phase === 'final' ? 'final' : undefined;
      return {
        type: 'text',
        text,
        phase,
        ...(isTextSegment(segment) && segment.format === 'user-input-failure' ? { format: segment.format } : {}),
      };
    })
    .filter((segment): segment is DisplaySegment => segment !== null
      && (segment.type === 'question_history' || isToolCallSegment(segment) || (isTextSegment(segment) && !!segment.text)));
  // Antigravity ACP 在调用 ask_question 后会紧跟吐出一段重复的纯文本问题清单；
  // 既然已有结构化提问卡片渲染，就过滤掉紧随其后的纯文本重复兜底（忽略夹在中间的纯空白文本段），避免页面重复展示。
  const deduped: DisplaySegment[] = [];
  for (let index = 0; index < normalized.length; index += 1) {
    const segment = normalized[index];
    if (isTextSegment(segment)) {
      let prevIdx = deduped.length - 1;
      while (prevIdx >= 0) {
        const candidate = deduped[prevIdx];
        if (!isTextSegment(candidate) || candidate.text.trim()) break;
        prevIdx -= 1;
      }
      const previous = prevIdx >= 0 ? deduped[prevIdx] : null;
      if (previous && isToolCallSegment(previous) && isAskQuestionToolSegment(previous)) {
        const questions = normalizeAskQuestionList(previous.input);
        if (isDuplicateAskQuestionFallbackText(segment.text, questions)) {
          continue;
        }
      }
    }
    deduped.push(segment);
  }
  return annotateMessageSegmentPhases(collapseToolSegmentsForDisplay(deduped));
}

function normalizeMessageSegments(message: ChatMessage): DisplaySegment[] {
  if (Array.isArray(message?.segments) && message.segments.length > 0) {
    return normalizeSegmentsForDisplay(message.segments);
  }

  const fallback: AssistantSegment[] = [];
  if (typeof message?.content === 'string' && message.content) {
    fallback.push({ type: 'text', text: message.content });
  }
  if (Array.isArray(message?.toolCalls)) {
    message.toolCalls.forEach((tool) => {
      if (!tool) return;
      fallback.push({ type: 'tool_call', ...tool, done: asDone(tool.done) });
    });
  }
  return normalizeSegmentsForDisplay(fallback);
}

/** 分组身份绑定原消息与显示分段位置，分页或工具缺 ID 时仍可重复定位。 */
export function messageToolGroupId(message: ChatMessage | undefined, segmentIndex: number): string | undefined {
  const identity = message?.messageId || message?.clientMessageId || message?.timestamp;
  return typeof identity === 'string' && identity ? JSON.stringify([identity, segmentIndex]) : undefined;
}

export function buildMessageSegmentElement(segment: DisplaySegment, groupId?: string): Element | null {
  if (!segment) return null;
  if (segment.type === 'tool_group') {
    return createToolGroupElement(segment.items || [], groupId);
  }
  if (segment.type === 'tool_call') {
    const askCard = createAskQuestionSegmentElement(segment);
    if (askCard) return askCard;
    const details = createToolCallElement(segment.id || nextLocalId('saved'), segment, asDone(segment.done));
    details.classList.add('msg-segment');
    return details;
  }
  if (segment.type === 'runtime_activity') {
    return createRuntimeActivityElement(segment);
  }
  if (segment.type === 'question_history') {
    return createQuestionHistoryElement(segment);
  }
  const text = typeof segment.text === 'string' ? segment.text : '';
  if (!text) return null;
  if (segment.format === 'user-input-failure') return createTextSegmentElement(text, { format: segment.format });
  if (segment.phase === 'process') return createProcessSegmentElement(text);
  return createTextSegmentElement(text, { phase: segment.phase || 'final' });
}

export function renderAssistantSegments(bubble: Element | null, message: ChatMessage): void {
  if (!bubble) return;
  bubble.innerHTML = '';
  normalizeMessageSegments(message).forEach((segment, index) => {
    const segmentEl = buildMessageSegmentElement(segment, messageToolGroupId(message, index));
    if (segmentEl) bubble.appendChild(segmentEl);
  });
  appendMessageAttachments(bubble, message?.attachments || []);
  bubble.appendChild(createAssistantMetaBar({ message, copyText }));
}
