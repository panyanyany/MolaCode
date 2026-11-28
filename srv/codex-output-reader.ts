// Codex output reader：负责增量读取 runtime output 文件，并把完整行交给 runtime 处理。

import type { PlogFn, RuntimeEntryLike } from './process-runner-types';

type FileSystemLike = {
  existsSync: (path: string) => boolean;
  readFileSync: (path: string, encoding: 'utf8') => string;
};

type OutputReaderDeps = {
  fs: FileSystemLike;
  plog?: PlogFn;
  processOutputLine: (entry: RuntimeEntryLike, line: string) => void;
};

export function createCodexOutputReader(deps: OutputReaderDeps) {
  const { fs, plog, processOutputLine } = deps;

  function drainOutputFile(
    entry: RuntimeEntryLike,
    onLine?: (line: string) => void,
    options: { flushRemainder?: boolean } = {},
  ): void {
    const emitLine = onLine || ((line: string) => processOutputLine(entry, line));
    const filePath = entry.outputPath;
    if (!filePath || !fs.existsSync(filePath)) return;
    let content = '';
    try {
      content = fs.readFileSync(filePath, 'utf8');
    } catch (error: unknown) {
      // 文件可能正在轮转或暂时不可读；跳过本次 tick，但保留定位信息。
      plog?.('WARN', 'codex_output_read_failed', {
        sessionId: entry.sessionId || null,
        path: filePath,
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const slice = content.slice(entry.outputOffset || 0);
    if (!slice) return;
    entry.outputOffset = content.length;
    const combined = `${entry.outputRemainder || ''}${slice}`;
    const lines = combined.split(/\r?\n/);
    entry.outputRemainder = lines.pop() || '';
    for (const line of lines) {
      const trimmed = String(line || '').trim();
      if (!trimmed) continue;
      try {
        emitLine(trimmed);
      } catch (error: unknown) {
        plog?.('WARN', 'codex_output_line_failed', {
          sessionId: entry.sessionId || null,
          lineLength: trimmed.length,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (options.flushRemainder) {
      const tail = String(entry.outputRemainder || '').trim();
      if (tail) emitLine(tail);
      entry.outputRemainder = '';
    }
  }

  function startOutputPolling(entry: RuntimeEntryLike): void {
    if (!entry?.outputPath) return;
    if (entry.outputPoller) clearInterval(entry.outputPoller);
    entry.outputPoller = setInterval(() => {
      drainOutputFile(entry);
    }, 120);
  }

  function stopOutputPolling(entry: RuntimeEntryLike): void {
    if (!entry?.outputPoller) return;
    clearInterval(entry.outputPoller);
    entry.outputPoller = null;
  }

  return {
    drainOutputFile,
    startOutputPolling,
    stopOutputPolling,
  };
}
