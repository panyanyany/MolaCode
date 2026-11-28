import fs from 'node:fs';
import path from 'node:path';

/** 轮转过大的应用日志，并删除超过保留期的历史日志。 */
export function cleanupApplicationLogs(
  logsDir: string,
  options: { maxBytes?: number; maxAgeMs?: number } = {},
): number {
  const maxBytes = Number(options.maxBytes || 50 * 1024 * 1024);
  const maxAgeMs = Number(options.maxAgeMs || 14 * 24 * 60 * 60 * 1000);
  const now = Date.now();
  let cleanedCount = 0;
  for (const file of fs.readdirSync(logsDir)) {
    const isRotatedLog = /^process\.log\.\d+$/.test(file);
    if (file !== 'process.log' && !isRotatedLog) continue;
    const filePath = path.join(logsDir, file);
    let stat: fs.Stats;
    try { stat = fs.statSync(filePath); } catch { continue; }
    if (!stat.isFile()) continue;
    if (isRotatedLog && now - stat.mtimeMs > maxAgeMs) {
      fs.unlinkSync(filePath);
      cleanedCount += 1;
      continue;
    }
    if (file === 'process.log' && stat.size > maxBytes) {
      const fd = fs.openSync(filePath, 'r');
      try {
        const start = Math.max(0, stat.size - maxBytes);
        const buffer = Buffer.alloc(maxBytes);
        const bytesRead = fs.readSync(fd, buffer, 0, maxBytes, start);
        fs.writeFileSync(filePath, buffer.subarray(0, bytesRead));
        cleanedCount += 1;
      } finally {
        fs.closeSync(fd);
      }
    }
  }
  return cleanedCount;
}
