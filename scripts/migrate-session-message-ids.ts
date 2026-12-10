// 历史一次性迁移脚本：专用于 SQLite 化前的遗留 <sessionId>.json 文件补齐 messageId；
// 现行会话已存储于 sessions.sqlite（新写入路径均由服务端补齐 messageId）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createMessageId } from '../srv/message-identity';

type MigrationOptions = {
  sessionsDir: string;
};

type MigrationResult = {
  fileCount: number;
  changedFileCount: number;
  changedMessageCount: number;
  marker: Record<string, unknown>;
};

const MARKER_VERSION = 1;
const LEGACY_MARKER_FILENAME = '.message-id-migration-v1.json';
const MARKER_FILENAME = '.message-id-migration-v1.marker';

// 只提取迁移统计；旧 marker 可能已被 normalizeSession 污染成会话对象。
function readLegacyMarker(filePath: string): { version?: number; completedAt?: string; fileCount?: number; changedFileCount?: number; changedMessageCount?: number } | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (value?.version !== MARKER_VERSION) return null;
    return {
      version: value.version,
      completedAt: value.completedAt,
      fileCount: value.fileCount,
      changedFileCount: value.changedFileCount,
      changedMessageCount: value.changedMessageCount,
    };
  } catch (error) {
    const wrapped = new Error(`legacy migration marker unreadable: ${filePath}: ${error?.message || String(error)}`);
    Error.captureStackTrace?.(wrapped, readLegacyMarker);
    throw wrapped;
  }
}

// 显式迁移旧会话：禁止在 loadSession 读取路径里隐式重写大文件。
export function migrateSessionMessageIds({ sessionsDir }: MigrationOptions): MigrationResult {
  const markerPath = path.join(sessionsDir, MARKER_FILENAME);
  const legacyMarkerPath = path.join(sessionsDir, LEGACY_MARKER_FILENAME);
  const files = fs.readdirSync(sessionsDir)
    .filter((file) => file.endsWith('.json') && !file.startsWith('.'));

  let changedFileCount = 0;
  let changedMessageCount = 0;
  const readFailures: string[] = [];

  for (const file of files) {
    const filePath = path.join(sessionsDir, file);
    try {
      const session = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const messages = Array.isArray(session?.messages) ? session.messages : [];
      let changed = false;
      for (const message of messages) {
        if (message && typeof message === 'object' && !message.messageId) {
          message.messageId = createMessageId();
          changed = true;
          changedMessageCount += 1;
        }
      }
      if (changed) {
        writeJsonAtomic(filePath, session);
        changedFileCount += 1;
      }
    } catch (error) {
      readFailures.push(`${filePath}: ${error?.message || String(error)}`);
    }
  }

  // 迁移不能静默吞掉坏文件；保留路径和原始错误便于人工修复。
  if (readFailures.length > 0) {
    const error = new Error(`session message id migration failed:\n${readFailures.join('\n')}`);
    Error.captureStackTrace?.(error, migrateSessionMessageIds);
    throw error;
  }

  const previous = readLegacyMarker(legacyMarkerPath);
  if (previous) fs.rmSync(legacyMarkerPath, { force: true });

  const marker = {
    version: MARKER_VERSION,
    completedAt: new Date().toISOString(),
    fileCount: files.length,
    changedFileCount,
    changedMessageCount,
    previous,
  };
  writeJsonAtomic(markerPath, marker);

  return {
    fileCount: files.length,
    changedFileCount,
    changedMessageCount,
    marker,
  };
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  const temporaryPath = `${filePath}.tmp-migrate-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(temporaryPath, filePath);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.url.replace(/^file:\/\//, ''))) {
  const sessionsDir = process.env.CC_WEB_SESSIONS_DIR || path.join(process.cwd(), 'sessions-ts');
  try {
    const result = migrateSessionMessageIds({ sessionsDir });
    console.log(`[message-id-migration] completed: ${JSON.stringify(result.marker)}`);
  } catch (error) {
    console.error('[message-id-migration] failed', error);
    process.exitCode = 1;
  }
}
