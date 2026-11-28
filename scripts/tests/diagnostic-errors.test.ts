import assert from 'node:assert/strict';
import test from 'node:test';
import { describeDiagnosticFailure, reportDiagnosticFailure } from '../../src/shared/diagnostic-errors';

test('诊断日志保留系统原因和调用帧，排除异常消息、凭据及循环原因链', () => {
  const cause = Object.assign(new Error('secret sample body'), { code: 'EIO' });
  const error = new Error('Bearer private-token', { cause });
  cause.cause = error;
  error.stack = 'Error: Bearer private-token\n    at exportSample (/tmp/private-token.ts:1:2)';
  const output = describeDiagnosticFailure(error, ['private-token']);
  assert.equal(output.causes.length, 2);
  assert.equal(output.causes[1].systemCode, 'EIO');
  assert.match(output.causes[0].stack[0], /exportSample/);
  assert.doesNotMatch(JSON.stringify(output), /private-token|secret sample body|Bearer/);
});

test('日志接收器抛错时仍输出安全原因，不能阻断原有响应', t => {
  const calls: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { calls.push(args); });
  assert.doesNotThrow(() => reportDiagnosticFailure({ code: 'diagnostic_failed', stage: 'upload' }, new Error('private body'), () => { throw new Error('logger failed'); }));
  assert.equal(calls.length, 2);
  assert.doesNotMatch(JSON.stringify(calls), /private body|logger failed/);
});
