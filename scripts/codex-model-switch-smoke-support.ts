import assert from 'node:assert/strict';

/** 原生错误可能将服务端 JSON 放进 message；只接受结构化型号拒绝，不匹配自然语言。 */
export function assertModelRejection(outcome: { status?: string; error?: { message?: string; code?: unknown } }) {
  assert.equal(outcome?.status, 'failed', '负例必须观察到真实拒绝');
  let code = outcome.error?.code;
  if (!code && outcome.error?.message) {
    const message = outcome.error.message;
    try { code = JSON.parse(message)?.error?.code; }
    catch { /* 非 JSON 错误不能作为结构化型号拒绝证据，交由下面的断言报告。 */ }
  }
  assert.equal(code, 'model_not_found', '负例失败原因必须是原生 model_not_found');
}

/** 验证和清理都属于验收；错误示范：try 内 return、finally 仅赋值会绕过末尾抛错。 */
export async function runModelSmokeWithCleanup(run: () => Promise<void>, cleanup: () => Promise<void>) {
  const errors: unknown[] = [];
  try { await run(); } catch (error) { errors.push(error); }
  try { await cleanup(); } catch (error) { errors.push(error); }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, '隔离原生验证与清理失败');
}
