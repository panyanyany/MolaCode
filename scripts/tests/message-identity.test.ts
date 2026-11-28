import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertMessageId,
  createMessageId,
} from '../../srv/message-identity';

test('createMessageId 生成唯一 UUID', () => {
  const first = createMessageId();
  const second = createMessageId();
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.notEqual(first, second);
});

test('assertMessageId 对合法 ID 放行，对非法 ID 抛出带定位信息的错误', () => {
  assert.doesNotThrow(() => assertMessageId('01890a5d-ac96-774b-bcce-b302099a8057'));
  assert.throws(
    () => assertMessageId(''),
    (error: unknown) => error instanceof Error && /messageId/.test(error.message),
  );
  assert.throws(
    () => assertMessageId(123),
    (error: unknown) => error instanceof Error && /messageId/.test(error.message),
  );
});
