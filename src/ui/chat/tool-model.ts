import type { ToolCallSegment } from './types';
import { isImageGenerationKind } from '../../shared/generated-images';

export type ToolStateClass = 'running' | 'done' | 'error' | 'unconfirmed';

export function toolKind(tool: ToolCallSegment | null | undefined): string {
  const metaKind = typeof tool?.meta?.kind === 'string' ? tool.meta.kind : '';
  return tool?.kind || metaKind || '';
}

export function toolTitle(tool: ToolCallSegment | null | undefined): string {
  if (isImageGenerationKind(toolKind(tool))) return '生成图片';
  const metaTitle = typeof tool?.meta?.title === 'string' ? tool.meta.title : '';
  if (metaTitle) return metaTitle;
  return tool?.name || 'Tool';
}

const TOOL_SUBTITLE_MAX_LENGTH = 120;

/** 折叠多行空白并截断超长文本，保证所有工具单行摘要口径一致。 */
function formatToolSubtitle(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const compact = raw.replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  return compact.length > TOOL_SUBTITLE_MAX_LENGTH
    ? `${compact.slice(0, TOOL_SUBTITLE_MAX_LENGTH - 3)}…`
    : compact;
}

/** 从工具输入对象中提取单行紧凑摘要，便于折叠列表一目了然。 */
function extractInputSummary(input: unknown): string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return '';
  const rec = input as Record<string, unknown>;
  const candidates = [
    rec.command,
    rec.file_path,
    rec.filePath,
    rec.path,
    rec.pattern,
    rec.query,
    rec.url,
    rec.description,
  ];
  for (const value of candidates) {
    const formatted = formatToolSubtitle(value);
    if (formatted) return formatted;
  }
  return '';
}

export function toolSubtitle(tool: ToolCallSegment | null | undefined): string {
  const metaSubtitle = formatToolSubtitle(tool?.meta?.subtitle);
  if (metaSubtitle) return metaSubtitle;
  if (toolKind(tool) === 'command_execution') {
    const input = tool?.input as { command?: unknown } | null | undefined;
    return formatToolSubtitle(input?.command);
  }
  return extractInputSummary(tool?.input);
}

export function stringifyToolValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function toolStateLabel(tool: ToolCallSegment | null | undefined, done: boolean): string {
  if (tool?.meta?.status === 'result_unconfirmed') return '结果未确认';
  if (!done) return 'Running';
  if (isImageGenerationKind(toolKind(tool)) && tool?.meta?.status === 'failed') return 'Error';
  if (toolKind(tool) === 'runtime_error') return 'Error';
  if (toolKind(tool) === 'command_execution' && typeof tool?.meta?.exitCode === 'number') {
    return `Exit ${tool.meta.exitCode}`;
  }
  return 'Done';
}

export function toolStateClass(tool: ToolCallSegment | null | undefined, done: boolean): ToolStateClass {
  if (tool?.meta?.status === 'result_unconfirmed') return 'unconfirmed';
  if (!done) return 'running';
  if (isImageGenerationKind(toolKind(tool)) && tool?.meta?.status === 'failed') return 'error';
  if (toolKind(tool) === 'runtime_error') return 'error';
  if (toolKind(tool) === 'command_execution' && typeof tool?.meta?.exitCode === 'number' && tool.meta.exitCode !== 0) {
    return 'error';
  }
  return 'done';
}

export function toolGroupSummaryText(toolItems: ToolCallSegment[]): string {
  const items = Array.isArray(toolItems) ? toolItems : [];
  const total = items.length;
  const running = items.filter((item) => item?.done === false).length;
  const failed = items.filter((item) => (
    toolStateClass(item, item?.done !== false) === 'error'
  )).length;
  const unconfirmed = items.filter(item => item?.meta?.status === 'result_unconfirmed').length;
  const stats = [];
  if (running > 0) stats.push(`${running} 个运行中`);
  if (unconfirmed > 0) stats.push(`${unconfirmed} 个结果未确认`);
  if (failed > 0) stats.push(`${failed} 个异常`);
  return [`${total} 个工具调用`, ...stats].join(' · ');
}
