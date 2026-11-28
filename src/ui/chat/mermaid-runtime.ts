import { version } from 'mermaid/package.json';
import type { Mermaid } from 'mermaid';

export const MERMAID_ASSET_PATH = `/vendor/mermaid-${version}.min.js`;
type DiagramEngine = Pick<Mermaid, 'render'>;
let enginePromise: Promise<DiagramEngine> | undefined;

/** 首次出现图表时才加载官方本地 bundle；失败透传，不影响普通 Markdown。 */
export function loadMermaid(): Promise<DiagramEngine> {
  if (!enginePromise) {
    enginePromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = MERMAID_ASSET_PATH;
      script.onload = () => {
        try {
          const engine = (window as Window & { mermaid?: Mermaid }).mermaid;
          if (!engine) {
            reject(new Error('Mermaid 资源已加载，但未提供渲染器'));
            return;
          }
          engine.initialize({
            startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true,
            theme: 'neutral', htmlLabels: false,
          });
          resolve(engine);
        } catch (error) {
          reject(error);
        }
      };
      script.onerror = () => reject(new Error(`Mermaid 资源加载失败：${MERMAID_ASSET_PATH}`));
      document.head.appendChild(script);
    });
  }
  return enginePromise;
}

/** 串行调用官方渲染器，有限缓存同时合并相同源码的并发请求。 */
export function createDiagramRenderer(load: () => Promise<DiagramEngine>, limit = 32) {
  type Entry = { promise: Promise<string | undefined>; consumers: Set<() => boolean>; pending: boolean };
  const cache = new Map<string, Entry>();
  let queue: Promise<void> = Promise.resolve();
  let nextId = 0;
  return (source: string, isActive: () => boolean = () => true): Promise<string | undefined> => {
    const cached = cache.get(source);
    if (cached) {
      if (cached.pending) cached.consumers.add(isActive);
      return cached.promise;
    }
    const consumers = new Set([isActive]);
    const hasConsumer = () => [...consumers].some(check => check());
    /** 同步移除跳过项，避免新使用者在 Promise 完成前拿到已取消的任务。 */
    const skip = () => {
      if (cache.get(source) === entry) cache.delete(source);
      return undefined;
    };
    const result = queue.then(async () => {
      // 错误示范：只在结果写回时检查节点，已移除图表仍会占用后续串行绘图时间。
      // 共享源码只要有一个有效使用者就继续；不强行中断已开始的官方 render。
      if (!hasConsumer()) return skip();
      const engine = await load();
      if (!hasConsumer()) return skip();
      return (await engine.render(`chat-mermaid-${++nextId}`, source)).svg;
    }).finally(() => {
      entry.pending = false;
      consumers.clear(); // 缓存只保留结果，不持有历史 DOM 节点。
    });
    const entry: Entry = { promise: result, consumers, pending: true };
    queue = result.then(() => undefined, () => undefined);
    cache.set(source, entry);
    if (cache.size > limit) cache.delete(cache.keys().next().value);
    return result;
  };
}

/** 错误示范：把流式输出中尚未闭合的 fence 交给 Mermaid，会反复解析并显示错误。 */
export function isClosedMermaidFence(raw: string): boolean {
  const lines = raw.trimEnd().split(/\r?\n/);
  const opening = lines[0]?.match(/^ {0,3}(`{3,}|~{3,})[ \t]*mermaid(?:[ \t].*)?$/i);
  if (!opening || lines.length < 2) return false;
  const marker = opening[1][0];
  return new RegExp(`^ {0,3}${marker}{${opening[1].length},}\\s*$`).test(lines[lines.length - 1]);
}
