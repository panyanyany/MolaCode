/**
 * 侧边栏预览投影：只服务标题、时间、消息数和点开前的弱缓存提示。
 * 完整工具日志必须由权威 session snapshot / history chunk 按需提供。
 */
import { SNAPSHOT_PROJECTIONS } from '../src/session/snapshot-projection';
import { isAskQuestionToolName } from '../src/shared/ask-question-tool';

/** 预览消息正文上限；足够识别会话主题，同时避免单条长回复拖垮批量响应。 */
const PREVIEW_TEXT_LIMIT = 800;
/** 工具命令、输出、reasoning 和嵌套载荷摘要的字符串上限。 */
const PREVIEW_DETAIL_LIMIT = 240;
/** 每条 assistant 消息最多保留的尾部 segment/toolCall 数。 */
const PREVIEW_SEGMENT_LIMIT = 20;
/** tool input 顶层字段上限；这里只控制投影宽度，不递归裁剪任意业务数组。 */
const PREVIEW_INPUT_ENTRY_LIMIT = 20;
/** AskUserQuestion 是交互输入；只保留其白名单结构，避免长文本进入批量预览。 */
const PREVIEW_ASK_QUESTION_LIMIT = 10;
const PREVIEW_ASK_OPTION_LIMIT = 10;
/** runtime activity/detail/meta 只保留渲染摘要所需字段。 */
const PREVIEW_META_ENTRY_LIMIT = 12;

type PreviewRecord = Record<string, unknown>;

/** Preview tool call 是展示投影契约；未知大字段不允许原样进入批量响应。 */
type PreviewToolCall = {
  type: 'tool_call';
  id?: unknown;
  name?: unknown;
  kind?: unknown;
  done: boolean;
  input?: unknown;
  result?: unknown;
  meta?: unknown;
};

/** 统一截断字符串并保留省略号，让预览行为可测试且不会暴露超大载荷。 */
function truncatePreviewText(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

/** 将嵌套数组或对象转成有界摘要；这是显式投影，不保留完整嵌套形状。 */
function summarizePreviewDetail(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return truncatePreviewText(value, PREVIEW_DETAIL_LIMIT);
  try {
    return truncatePreviewText(JSON.stringify(value), PREVIEW_DETAIL_LIMIT);
  } catch (error) {
    // JSON 循环引用属于上游数据错误；预览只保留类型摘要，但不在批量接口中隐藏原始异常类型。
    return `[unserializable ${typeof value}: ${error instanceof Error ? error.message : String(error)}]`;
  }
}

/** 只保留 primitive meta；对象/数组可能携带运行态快照，不适合进入批量预览。 */
function projectPreviewMeta(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return Object.fromEntries(Object.entries(value as PreviewRecord)
    .filter(([, item]) => item === null || ['string', 'number', 'boolean'].includes(typeof item))
    .slice(0, PREVIEW_META_ENTRY_LIMIT)
    .map(([key, item]) => [key, typeof item === 'string' ? truncatePreviewText(item, PREVIEW_DETAIL_LIMIT) : item]));
}

/** AskUserQuestion 必须保留 questions 数组，否则弱缓存会丧失交互结构。 */
function projectAskUserQuestionInput(value: unknown): unknown {
  let source: unknown = value;
  if (typeof source === 'string') {
    try {
      source = JSON.parse(source);
    } catch {
      return truncatePreviewText(source as string, PREVIEW_DETAIL_LIMIT);
    }
  }
  if (!source || typeof source !== 'object' || !Array.isArray((source as PreviewRecord).questions)) {
    return summarizePreviewInput(source);
  }
  const questions = ((source as PreviewRecord).questions as unknown[])
    .slice(0, PREVIEW_ASK_QUESTION_LIMIT)
    .map((question) => {
      if (!question || typeof question !== 'object' || Array.isArray(question)) return question;
      const sourceQuestion = question as PreviewRecord;
      return {
        ...sourceQuestion,
        header: typeof sourceQuestion.header === 'string' ? truncatePreviewText(sourceQuestion.header, PREVIEW_DETAIL_LIMIT) : sourceQuestion.header,
        question: typeof sourceQuestion.question === 'string' ? truncatePreviewText(sourceQuestion.question, PREVIEW_DETAIL_LIMIT) : sourceQuestion.question,
        options: Array.isArray(sourceQuestion.options)
          ? (sourceQuestion.options as unknown[]).slice(0, PREVIEW_ASK_OPTION_LIMIT).map((option) => {
            if (typeof option === 'string') return truncatePreviewText(option, PREVIEW_DETAIL_LIMIT);
            if (!option || typeof option !== 'object' || Array.isArray(option)) return option;
            const sourceOption = option as PreviewRecord;
            return {
              ...sourceOption,
              label: typeof sourceOption.label === 'string' ? truncatePreviewText(sourceOption.label, PREVIEW_DETAIL_LIMIT) : sourceOption.label,
              description: typeof sourceOption.description === 'string' ? truncatePreviewText(sourceOption.description, PREVIEW_DETAIL_LIMIT) : sourceOption.description,
            };
          })
          : sourceQuestion.options,
      };
    });
  return { ...(source as PreviewRecord), questions };
}

/**
 * 保留 input 顶层形状，便于弱缓存继续识别 command/message 等常用字段；
 * 嵌套数组和对象整体转成摘要，而不是按统一上限静默丢项。
 */
function summarizePreviewInput(value: unknown, toolName = ''): unknown {
  if (value === null || value === undefined) return value;
  // 提问工具入参可能是对象或 JSON 字符串，必须先于非对象拦截进入专用白名单投影。
  if (isAskQuestionToolName(toolName)) return projectAskUserQuestionInput(value);
  if (typeof value !== 'object' || Array.isArray(value)) return summarizePreviewDetail(value);
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .slice(0, PREVIEW_INPUT_ENTRY_LIMIT)
    .map(([key, item]) => [key, summarizePreviewDetail(item)]));
}

/** 工具调用使用显式白名单；未知大字段不进入批量预览。 */
function projectPreviewToolCall(toolCall: PreviewRecord): PreviewToolCall {
  return {
    type: 'tool_call',
    id: typeof toolCall.id === 'string' ? truncatePreviewText(toolCall.id, PREVIEW_DETAIL_LIMIT) : toolCall.id,
    name: typeof toolCall.name === 'string' ? truncatePreviewText(toolCall.name, PREVIEW_DETAIL_LIMIT) : toolCall.name,
    kind: toolCall.kind ?? null,
    done: toolCall.done !== false,
    input: 'input' in toolCall ? summarizePreviewInput(toolCall.input, typeof toolCall.name === 'string' ? toolCall.name : '') : undefined,
    result: 'result' in toolCall ? summarizePreviewDetail(toolCall.result) : undefined,
    meta: projectPreviewMeta(toolCall.meta),
  };
}

/** 文本段也做显式摘要；否则 20 个长 reasoning segment 仍可能把批量预览撑大。 */
function projectPreviewSegment(segment: unknown): unknown {
  if (!segment || typeof segment !== 'object' || Array.isArray(segment)) return segment;
  const source = segment as Record<string, unknown>;
  if (source.type === 'text') {
    return {
      ...source,
      text: typeof source.text === 'string' ? truncatePreviewText(source.text, PREVIEW_DETAIL_LIMIT) : source.text,
    };
  }
  if (source.type !== 'tool_call') return segment;
  return projectPreviewToolCall(source);
}

/** runtime activity 只保留标题、状态等摘要；detail/meta 可能携带完整运行态。 */
function projectPreviewRuntimeActivity(source: PreviewRecord): PreviewRecord {
  return {
    type: source.type,
    activityId: typeof source.activityId === 'string' ? truncatePreviewText(source.activityId, PREVIEW_DETAIL_LIMIT) : source.activityId,
    agent: source.agent ?? null,
    kind: source.kind ?? null,
    title: typeof source.title === 'string' ? truncatePreviewText(source.title, PREVIEW_DETAIL_LIMIT) : source.title,
    detail: typeof source.detail === 'string' ? truncatePreviewText(source.detail, PREVIEW_DETAIL_LIMIT) : '',
    status: source.status ?? null,
    sourceEventType: source.sourceEventType ?? null,
    timestamp: source.timestamp ?? null,
    meta: projectPreviewMeta(source.meta),
  };
}

/** attachments 只保留元数据；文件内容和完整上传对象不进入批量预览。 */
function projectPreviewAttachments(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.slice(0, PREVIEW_SEGMENT_LIMIT).map((attachment) => {
    if (!attachment || typeof attachment !== 'object' || Array.isArray(attachment)) return attachment;
    const source = attachment as PreviewRecord;
    return {
      id: source.id ?? null,
      kind: source.kind ?? null,
      filename: source.filename ?? source.name ?? null,
      mime: source.mime ?? null,
      size: source.size ?? null,
      storageState: source.storageState ?? null,
      createdAt: source.createdAt ?? null,
      expiresAt: source.expiresAt ?? null,
    };
  });
}

/** 只裁剪 assistant 的可见工作流；消息身份、时间戳和计数不参与裁剪。 */
function projectPreviewMessage(message: Record<string, unknown>): Record<string, unknown> {
  const projected: Record<string, unknown> = {
    ...message,
    content: typeof message.content === 'string'
      ? truncatePreviewText(message.content, PREVIEW_TEXT_LIMIT)
      : message.content,
  };

  if (Array.isArray(projected.segments)) {
    // 只在权威历史携带题目与答案，轻量预览不复制大段问答。
    const withoutQuestions = projected.segments.filter(segment => segment?.type !== 'question_history');
    projected.segments = withoutQuestions.slice(-PREVIEW_SEGMENT_LIMIT).map((segment) => {
      if (!segment || typeof segment !== 'object' || Array.isArray(segment)) return segment;
      const source = segment as PreviewRecord;
      if (source.type === 'runtime_activity') return projectPreviewRuntimeActivity(source);
      return projectPreviewSegment(source);
    });
  }
  if (Array.isArray(projected.toolCalls)) {
    projected.toolCalls = projected.toolCalls
      .slice(-PREVIEW_SEGMENT_LIMIT)
      .map((toolCall) => (
        toolCall && typeof toolCall === 'object' && !Array.isArray(toolCall)
          ? projectPreviewToolCall(toolCall as Record<string, unknown>)
          : toolCall
      ));
  }
  if (Array.isArray(projected.attachments)) {
    projected.attachments = projectPreviewAttachments(projected.attachments);
  }
  return projected;
}

/**
 * 构建已裁剪的 preview snapshot。historyBuffered 必须在上游压缩前计算，
 * 因此这里只替换 messages，不改服务端权威消息计数。
 */
export function projectSessionPreviewPayload<T extends Record<string, unknown>>(payload: T): T {
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  return {
    ...payload,
    // 标记为低载荷投影；export 与权威状态同步不得把它当成完整事实。
    projection: SNAPSHOT_PROJECTIONS[0],
    messages: messages.map((message) => (
      message && typeof message === 'object' && !Array.isArray(message)
        ? projectPreviewMessage(message as Record<string, unknown>)
        : message
    )),
  };
}
