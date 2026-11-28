import fs from 'node:fs/promises';
import type { AgyOption, AgyOptionKind, AgySessionOptions } from '../src/shared/agy-session-options';
import { MAX_FILE_IMAGE_BYTES } from '../src/shared/files';
import { acpRecord } from './agy-runtime';

const CONFIG_OPTIONS = { model: 'model', effort: 'thought_level' } as const;
export type AgyOptionsSelection = Partial<Record<AgyOptionKind, string>>;
export type AgyRequest = (method: string, args: unknown) => Promise<unknown>;

function projectChoices(raw: unknown): AgyOption['choices'] {
  const choices: AgyOption['choices'] = [];
  if (!Array.isArray(raw)) return choices;
  const seen = new Set<string>();
  for (const candidate of raw.flatMap(item => {
    const child = acpRecord(item).options;
    return Array.isArray(child) ? child : [item];
  })) {
    const { value, name } = acpRecord(candidate);
    if (typeof value !== 'string' || !value || seen.has(value)) continue;
    seen.add(value);
    choices.push({ value, label: typeof name === 'string' && name ? name : value });
  }
  return choices;
}

/** 只向网页投影当前原生会话公开的模型和思考强度。 */
export function projectAgyOptions(raw: unknown): AgySessionOptions {
  const result: AgySessionOptions = {};
  if (!Array.isArray(raw)) return result;
  for (const item of raw) {
    const { id, options, currentValue } = acpRecord(item);
    const key = id === CONFIG_OPTIONS.model ? 'model' : id === CONFIG_OPTIONS.effort ? 'effort' : null;
    if (key && typeof currentValue === 'string') result[key] = { current: currentValue, choices: projectChoices(options) };
  }
  return result;
}

/** 只发送 ACP 当前公布的选择，并使用 ACP 确认结果更新两个菜单。 */
export async function updateAgyOption(request: AgyRequest, sessionId: string, current: AgySessionOptions,
  kind: AgyOptionKind, value: string): Promise<AgySessionOptions> {
  if (!current[kind]?.choices.some(choice => choice.value === value)) {
    throw new Error('Antigravity 当前会话的设置项不可用，请重新获取选项。');
  }
  const reply = acpRecord(await request('session/set_config_option', { sessionId, configId: CONFIG_OPTIONS[kind], value }));
  const options = projectAgyOptions(reply.configOptions);
  if (options[kind]?.current !== value) throw new Error('Antigravity 未确认该设置，请重新获取选项。');
  return options;
}

/** 模型先于思考强度应用，后一项始终以模型确认后返回的选项为准。 */
export async function applySavedAgyOptions(request: AgyRequest, sessionId: string, initial: AgySessionOptions,
  saved: AgyOptionsSelection | undefined, recover = false): Promise<AgySessionOptions> {
  let options = initial;
  for (const kind of ['model', 'effort'] as const) {
    const value = saved?.[kind];
    if (typeof value !== 'string' || !value || options[kind]?.current === value) continue;
    // 面板允许从撤下的旧选项恢复，实际发送严格要求已保存选择仍可用。
    if (recover && !options[kind]?.choices.some(choice => choice.value === value)) continue;
    options = await updateAgyOption(request, sessionId, options, kind, value);
  }
  return options;
}

export type AgyAttachment = { path: string; mime: string };
type AgyPromptItem = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

/** 按已经验证归属的附件路径读取图片，限制原始字节，不把路径交给模型。 */
export async function makeAgyPrompt(text: string, attachments: readonly AgyAttachment[]): Promise<AgyPromptItem[]> {
  const prompt: AgyPromptItem[] = text ? [{ type: 'text', text }] : [];
  for (const attachment of attachments) {
    try {
      if (!/^image\/[a-z0-9.+-]+$/i.test(attachment.mime)) throw new Error('不支持的图片格式');
      const handle = await fs.open(attachment.path, 'r');
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_FILE_IMAGE_BYTES) {
          throw new Error('图片大小超出限制');
        }
        const data = Buffer.alloc(stat.size + 1);
        const { bytesRead } = await handle.read(data, 0, data.length, 0);
        if (bytesRead !== stat.size) throw new Error('图片内容已发生变化');
        prompt.push({ type: 'image', data: data.subarray(0, bytesRead).toString('base64'), mimeType: attachment.mime });
      } finally {
        await handle.close();
      }
    } catch {
      throw new Error('Antigravity 无法读取图片附件。');
    }
  }
  return prompt;
}
