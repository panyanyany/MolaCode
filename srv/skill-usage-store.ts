import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SKILL_WINDOW_MS } from '../src/shared/skill-ranking';

type AcceptedSkills = {
  sessionId: string;
  clientMessageId: string;
  /** 仅由服务端目录解析，标识已区分 Agent、来源和项目归属。 */
  skillIds: readonly string[];
};

/** 使用记录与聊天正文分库。按需打开，让目录读写失败可由调用方局部降级。 */
export function createSkillUsageStore({ sessionsDir, now = Date.now }: { sessionsDir: string; now?: () => number }) {
  let connection: DatabaseSync | undefined;

  function open() {
    if (connection) return connection;
    mkdirSync(sessionsDir, { recursive: true });
    const db = new DatabaseSync(join(sessionsDir, 'skill-usage.sqlite'));
    try {
      db.exec(`
        PRAGMA busy_timeout = 500;
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS skill_usage (
          skill_id TEXT NOT NULL,
          message_key BLOB NOT NULL,
          used_at INTEGER NOT NULL,
          PRIMARY KEY (skill_id, message_key)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS skill_usage_time ON skill_usage(used_at);
      `);
      connection = db;
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  /** 无需后台任务，菜单读取或确认写入时按时间索引淘汰过期记录。 */
  function recent(timestamp: number) {
    const db = open();
    db.prepare('DELETE FROM skill_usage WHERE used_at <= ?').run(timestamp - SKILL_WINDOW_MS);
    return db;
  }

  return {
    /** 同一消息的所有技能一次原子写入，重复受理时不增加次数也不刷新时间。 */
    recordAccepted({ sessionId, clientMessageId, skillIds }: AcceptedSkills): void {
      if (!skillIds.length || !sessionId || !clientMessageId) return;
      const key = createHash('sha256').update(JSON.stringify([sessionId, clientMessageId])).digest();
      const timestamp = now();
      recent(timestamp).prepare(`
        INSERT INTO skill_usage (skill_id, message_key, used_at)
        SELECT value, ?, ? FROM json_each(?) WHERE true
        ON CONFLICT (skill_id, message_key) DO NOTHING
      `).run(key, timestamp, JSON.stringify(skillIds));
    },

    /** 使用时间交给共享排序逻辑计算热度。 */
    read(skillIds: readonly string[], timestamp = now()): Map<string, number[]> {
      const result = new Map<string, number[]>();
      if (!skillIds.length) return result;
      // 只读取当前目录中的技能，json_each 避免大量技能超过参数个数限制。
      const query = recent(timestamp).prepare(`
        SELECT skill_id, used_at FROM skill_usage
        WHERE used_at <= ? AND skill_id IN (SELECT value FROM json_each(?))
        ORDER BY used_at DESC
      `);
      for (const row of query.iterate(timestamp, JSON.stringify(skillIds))) {
        const id = String(row.skill_id);
        const times = result.get(id) ?? [];
        times.push(Number(row.used_at));
        result.set(id, times);
      }
      return result;
    },

    close(): void {
      connection?.close();
      connection = undefined;
    },
  };
}
