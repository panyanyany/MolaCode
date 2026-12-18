import test from 'node:test';
import assert from 'node:assert/strict';
import { pickQuota } from '../../src/ui/quota-battery';
import { formatQuotaPercent, quotaStatus } from '../../src/ui/quota-state';
import type { QuotaWindow } from '../../src/shared/model-usage';

function quota(group: string, remainingPercent: number, resetsAt: number | null = null): QuotaWindow {
  return { group, label: '每周', remainingPercent, resetsAt };
}

test('电池按当前模型额度池选最低有效剩余值，排除过期和其他产品', () => {
  const now = Date.now();
  const codex = { agent: 'codex' as const, checkedAt: now, windows: [
    quota('other', 2), quota('codex', 0, now + 4), quota('codex', 55), quota('codex', 30),
  ] };
  assert.equal(pickQuota(codex, 'gpt-6-luna', now + 2)?.remainingPercent, 0);
  assert.equal(pickQuota(codex, 'gpt-6-luna', now + 5)?.remainingPercent, 30);
  assert.equal(pickQuota({ ...codex, windows: [quota('other', 10)] }, 'gpt-6-luna'), null);
  const agy = { agent: 'agy' as const, checkedAt: now, windows: [
    quota('Claude and GPT models', 10), quota('Gemini Models', 53), quota('Gemini Models', 31),
  ] };
  assert.equal(pickQuota(agy, 'gemini-4-neon')?.remainingPercent, 31);
  assert.equal(pickQuota(agy, 'claude-sonnet')?.remainingPercent, 10);
  assert.equal(pickQuota({ ...agy, error: '过期' }, 'gemini')?.remainingPercent, 31);
  assert.equal(pickQuota({ ...agy, stale: true }, 'gemini', now + 1)?.remainingPercent, 31);
  assert.equal(pickQuota({ ...agy, checkedAt: now - 90_001 }, 'gemini', now)?.remainingPercent, 31);
  assert.equal(pickQuota({ agent: 'agy', windows: [], checkedAt: 0, pending: true }, 'gemini', now), null);
});

test('额度窗口过期排除，旧读数短期保留并停止参与低额告警', () => {
  const now = Date.now();
  const old = { agent: 'codex' as const, checkedAt: now, windows: [quota('codex', 40)] };
  assert.equal(pickQuota({ ...old, windows: [quota('codex', 0, now - 1), quota('codex', 0.4)] }, 'gpt-6', now)?.remainingPercent, 0.4);
  assert.equal(formatQuotaPercent(0.4), '<1%');
  assert.equal(pickQuota({ ...old, windows: [quota('codex', 0)] }, 'gpt-6', now)?.remainingPercent, 0, '真零额度保留');
  assert.equal(quotaStatus(old, now + 100_000), 'stale');
  assert.equal(pickQuota(old, 'gpt-6', now + 301_000), null);
  assert.equal(quotaStatus(old, now + 301_000), 'unavailable');
});
