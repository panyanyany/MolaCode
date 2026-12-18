import assert from 'node:assert/strict';
import test from 'node:test';

import { consumePendingThreadCarryover, markPendingThreadCarryover, peekPendingThreadCarryover } from '../../srv/session-thread-carryover';

test('压缩丢提示续接标记在失败后保留，并仅在启动确认后消费', () => {
  for (const reason of ['context_compacted_lost_prompt', 'context_compacted_lost_prompt_no_retry'] as const) {
    const session: any = { id: 'compact-lost-prompt' };
    const marked = markPendingThreadCarryover(session, reason, { previousRuntimeId: 'runtime-old' });

    // 两种终态都持久化为普通发送可消费的同一原因；失败时不调用消费入口即可保留标记。
    assert.equal(peekPendingThreadCarryover(session), marked);
    assert.equal(peekPendingThreadCarryover(session).reason, 'context_compacted_lost_prompt');
    assert.equal(peekPendingThreadCarryover(session).previousRuntimeId, 'runtime-old');

    assert.equal(consumePendingThreadCarryover(session), marked);
    assert.equal(peekPendingThreadCarryover(session), null);
  }
});
