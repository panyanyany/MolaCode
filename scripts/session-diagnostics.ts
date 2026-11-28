import { open, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateDiagnosticParams } from '../src/shared/client-diagnostics-protocol';
import { MAX_TRAFFIC_SAMPLE_BYTES } from '../src/shared/traffic-recording';

const safeId = /^[a-zA-Z0-9_.:-]{1,128}$/;
/** CLI 参数只接收业务身份；认证值仅来自环境变量，永不插入 URL 或异常。 */
function parse(args: string[]) {
  const [command, ...rest] = args;
  const flags = new Map<string, string>();
  const positional: string[] = [];
  for (let index = 0; index < rest.length; index++) {
    const value = rest[index];
    if (value.startsWith('--')) {
      if (!['--session', '--target', '--params', '--output'].includes(value) || flags.has(value) || !rest[index + 1] || rest[index + 1].startsWith('--')) throw new Error('invalid arguments');
      flags.set(value, rest[++index]);
    } else positional.push(value);
  }
  const allowed = command === 'targets' ? ['--session'] : command === 'call' ? ['--target', '--params'] : command === 'get' ? ['--output'] : [];
  if (!['targets', 'call', 'get'].includes(command) || [...flags.keys()].some(key => !allowed.includes(key))
    || positional.length !== (command === 'targets' ? 0 : 1)) throw new Error('invalid arguments');
  for (const key of ['--session', '--target']) if (flags.has(key) && !safeId.test(flags.get(key)!)) throw new Error('invalid arguments');
  if (command === 'get' && (!/^[a-f0-9]{32}$/.test(positional[0]) || !flags.get('--output'))) throw new Error('invalid arguments');
  return { command, positional, flags };
}

/** 明确指定远程地址必须使用 HTTPS；禁止 URL 凭据与重定向泄露认证头。 */
function origin(value: string) {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/'
      || !['http:', 'https:'].includes(url.protocol)
      || (url.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) throw new Error();
    return url.origin;
  } catch { throw new Error('invalid origin'); }
}

/** 控制响应有界读取，服务端错误只显示稳定代码。 */
async function bounded(response: Response, limit: number) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('empty_response');
  const chunks: Buffer[] = []; let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read(); if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > limit) throw new Error('response_size_limit');
      chunks.push(Buffer.from(next.value));
    }
    return Buffer.concat(chunks);
  } catch (error) { await reader.cancel().catch(() => {}); throw error; }
  finally { reader.releaseLock(); }
}

/** 可导入的 CLI 入口用于隔离 HTTP 回归，导入本身不会发送网络请求。 */
export async function runSessionDiagnostics(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const { command, positional, flags } = parse(args);
  const token = env.WEBCODING_DIAGNOSTICS_TOKEN;
  if (!token || /[\r\n]/.test(token)) throw new Error('missing_authentication');
  const base = origin(env.WEBCODING_DIAGNOSTICS_URL ?? 'http://127.0.0.1:8002');
  let path = '/api/diagnostics/targets';
  let body: string | undefined;
  if (command === 'targets' && flags.has('--session')) path += `?sessionId=${encodeURIComponent(flags.get('--session')!)}`;
  if (command === 'get') path = `/api/diagnostics/artifacts/${positional[0]}`;
  if (command === 'call') {
    path = '/api/diagnostics/call';
    try {
      const params = validateDiagnosticParams(positional[0], JSON.parse(flags.get('--params') ?? '{}'));
      body = JSON.stringify({ method: positional[0], ...(flags.has('--target') ? { targetId: flags.get('--target') } : {}), params });
    } catch { throw new Error('invalid arguments'); }
  }
  let response: Response;
  try {
    response = await fetch(`${base}${path}`, { method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(35_000),
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body });
  } catch { throw new Error('network_failed'); }
  if (!response.ok) {
    let code = 'diagnostic_failed';
    try { const parsed = JSON.parse((await bounded(response, 8192)).toString()); if (/^[a-z_]{1,64}$/.test(parsed.error?.code)) code = parsed.error.code; } catch { /* 不输出原始服务端错误。 */ }
    throw new Error(`HTTP ${response.status}: ${code}`);
  }
  if (command !== 'get') {
    try { return JSON.stringify(JSON.parse((await bounded(response, 65_536)).toString())); }
    catch { throw new Error('invalid_response'); }
  }
  const output = resolve(flags.get('--output')!);
  const file = await open(output, 'wx', 0o600);
  let closed = false;
  try {
    const reader = response.body?.getReader();
    if (!reader) throw new Error('empty_response');
    let bytes = 0;
    try {
      for (;;) {
        const next = await reader.read(); if (next.done) break;
        bytes += next.value.byteLength;
        if (bytes > MAX_TRAFFIC_SAMPLE_BYTES) throw new Error('response_size_limit');
        await file.writeFile(next.value);
      }
    } catch (error) { await reader.cancel().catch(() => {}); throw error; }
    finally { reader.releaseLock(); }
    await file.sync();
    return JSON.stringify({ ok: true, output, bytes });
  } catch { await file.close(); closed = true; await rm(output, { force: true }); throw new Error('download_failed'); }
  finally { if (!closed) await file.close(); }
}

const invoked = typeof require !== 'undefined' ? require.main === module
  : !!process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invoked) {
  void runSessionDiagnostics(process.argv.slice(2)).then(value => { process.stdout.write(`${value}\n`); }, error => {
    const message = error instanceof Error ? error.message : 'diagnostic_failed';
    process.stderr.write(`${/^[a-z_ ]+$|^HTTP \d+: [a-z_]+$/.test(message) ? message : 'diagnostic_failed'}\n`);
    process.exitCode = 1;
  });
}
