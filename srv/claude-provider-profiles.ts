// claude 会话级 Provider 档案：直接扫 `~/.claude/settings*.json`。
// 为什么不用 codex 的原生 provider 目录：那是为 `wire_api = "responses"` 配的 OpenAI 端点清单，
// 不代表能说 Anthropic 协议（实测 9 个里只有 2 个支持 /v1/messages）；而 settings.<name>.json
// 是 Claude Code 自己的配置格式，同一份档案在终端也能用 `claude --settings <file>`。
// 错误示范：在 webcoding 里再维护一份 provider 白名单——菜单就与 Claude 侧的真实配置脱节了。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 只接受 `settings.<id>.json`；id 同时用于拼文件名，必须严格限制字符集以防路径穿越。 */
const PROFILE_FILE_PATTERN = /^settings\.([A-Za-z0-9._-]+)\.json$/;
const PROFILE_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
/** settings.local.json 是 Claude Code 的项目级本地设置惯用名，不作为 provider 档案。 */
const RESERVED_PROFILE_IDS = new Set(['local']);

export type ClaudeProviderProfile = {
  /** 档案名中间段，例如 settings.necoapi.json → necoapi；也是会话里持久化的取值。 */
  id: string;
  /** 该档案指向的 base URL，仅用于日志/诊断，不下发给前端。 */
  baseUrl: string;
};

export type ClaudeProviderProfileDirectory = {
  profiles: ClaudeProviderProfile[];
  readError: { message?: string } | null;
  /**
   * 形如 settings.<id>.json 但用不了的档案（坏 JSON / 缺 ANTHROPIC_BASE_URL）。
   * 不能静默丢弃：菜单少一项时，用户需要知道是「没配」还是「配坏了」。
   */
  skipped: Array<{ file: string; reason: string; detail: string | null }>;
};

export type ClaudeProviderProfileLogger = (level: string, event: string, payload?: Record<string, unknown>) => void;

export function resolveClaudeSettingsDir(dir?: string | null): string {
  if (dir) return dir;
  const home = process.env.HOME || process.env.USERPROFILE || os.homedir?.() || '';
  return path.join(home, '.claude');
}

/**
 * 读取结果用「可选字段」而不是判别联合：本项目 server tsconfig 的 strict 为 false，
 * 判别联合在这里不会收窄（TS2339），写成 value/reason 更稳。
 */
type ProfileJsonResult = {
  value: Record<string, any> | null;
  /** 稳定的失败原因码：测试与日志都可依赖；成功为 null。 */
  reason: 'not_found' | 'read_failed' | 'json_parse_failed' | 'not_a_json_object' | null;
  /** 原始错误文本，只用于给人看的错误文案与日志详情。 */
  detail: string | null;
};

function readProfileJson(filePath: string): ProfileJsonResult {
  let raw = '';
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error: any) {
    const detail = error?.code ? `${error.code}: ${error.message}` : String(error?.message || error);
    const reason = error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? 'not_found' : 'read_failed';
    return { value: null, reason, detail };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { value: null, reason: 'not_a_json_object', detail: null };
    return { value: parsed, reason: null, detail: null };
  } catch (error: any) {
    // 单个档案损坏不应让整个菜单消失，但必须留下原因（调用方负责记日志）。
    return { value: null, reason: 'json_parse_failed', detail: String(error?.message || error) };
  }
}

function profileEnvBaseUrl(env: unknown): string {
  const baseUrl = String((env as Record<string, unknown> | null)?.['ANTHROPIC_BASE_URL'] || '').trim();
  return baseUrl;
}

/** 扫描 settings 目录，返回可作为 claude 会话 Provider 的档案（必须带 ANTHROPIC_BASE_URL）。 */
export function readClaudeProviderProfiles(
  dir?: string | null,
  logger?: ClaudeProviderProfileLogger | null,
): ClaudeProviderProfileDirectory {
  const settingsDir = resolveClaudeSettingsDir(dir);
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(settingsDir);
  } catch (error: any) {
    // 目录不存在等同于「还没有任何档案」；权限/IO 错误必须保留诊断。
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { profiles: [], readError: null, skipped: [] };
    return { profiles: [], readError: { message: error?.message || String(error) }, skipped: [] };
  }

  const profiles: ClaudeProviderProfile[] = [];
  const skipped: ClaudeProviderProfileDirectory['skipped'] = [];
  for (const entry of entries) {
    const matched = PROFILE_FILE_PATTERN.exec(entry);
    if (!matched) continue;
    const id = matched[1];
    if (RESERVED_PROFILE_IDS.has(id)) continue;
    const parsed = readProfileJson(path.join(settingsDir, entry));
    if (!parsed.value) {
      skipped.push({ file: entry, reason: parsed.reason || 'read_failed', detail: parsed.detail || null });
      continue;
    }
    const baseUrl = profileEnvBaseUrl(parsed.value.env);
    if (!baseUrl) {
      skipped.push({ file: entry, reason: 'missing_anthropic_base_url', detail: null });
      continue;
    }
    profiles.push({ id, baseUrl });
  }
  profiles.sort((left, right) => left.id.localeCompare(right.id));

  if (logger && skipped.length > 0) {
    for (const item of skipped) {
      // baseUrl 在这里只对「缺 base_url」之外的档案有意义；带上它便于确认这个坏档案原本想指向哪。
      logger('WARN', 'claude_provider_profile_skipped', {
        file: item.file,
        reason: item.reason,
        detail: item.detail,
        dir: settingsDir,
      });
    }
  }
  return { profiles, readError: null, skipped };
}

/** 只要 id 列表：前端菜单与 codex 的 nativeProviders 保持同一种形状。 */
export function listClaudeProviderProfileIds(dir?: string | null): string[] {
  return readClaudeProviderProfiles(dir).profiles.map((profile) => profile.id);
}

/**
 * 把选中的档案解析成 claude 子进程要用的环境变量。
 * 只取 env 块（档案里可能还有 availableModels / plugins / mcpServers，那些不该被会话级覆盖带进来）。
 */
export function resolveClaudeProviderProfileEnv(
  profileId: unknown,
  dir?: string | null,
): { env: Record<string, string>; error: string | null } {
  const id = String(profileId || '').trim();
  if (!id) return { env: {}, error: null };
  if (!PROFILE_ID_PATTERN.test(id) || RESERVED_PROFILE_IDS.has(id)) {
    return { env: {}, error: `Claude Provider 档案名非法：${id}` };
  }

  const filePath = path.join(resolveClaudeSettingsDir(dir), `settings.${id}.json`);
  const parsed = readProfileJson(filePath);
  if (!parsed.value) {
    if (parsed.reason === 'not_found') {
      return { env: {}, error: `找不到 Claude Provider 档案：settings.${id}.json` };
    }
    return { env: {}, error: `Claude Provider 档案 settings.${id}.json 无法读取：${parsed.detail || parsed.reason}` };
  }
  const env = (parsed.value.env && typeof parsed.value.env === 'object' ? parsed.value.env : null) as Record<string, unknown> | null;
  if (!env) {
    return { env: {}, error: `Claude Provider 档案 settings.${id}.json 里没有 env 配置。` };
  }
  if (!profileEnvBaseUrl(env)) {
    return { env: {}, error: `Claude Provider 档案 settings.${id}.json 缺少 ANTHROPIC_BASE_URL。` };
  }

  const resolved: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value === null) continue;
    resolved[key] = String(value);
  }
  return { env: resolved, error: null };
}
