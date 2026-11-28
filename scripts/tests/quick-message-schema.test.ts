import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeQuickMessagesConfig } from '../../srv/quick-messages';
import {
  importQuickMessageConfig,
  normalizeQuickMessageConfig,
  serializeQuickMessageConfig,
} from '../../src/ui/quick-message-schema';

const quickMessageFixture = {
  groups: [],
  items: [
    { id: 'qm-now', text: 'send now', groupId: null, order: 1, immediateSend: true },
    { id: 'qm-later', text: 'fill only', groupId: null, order: 2 },
  ],
};

test('quick message schema preserves immediate send flag on client and server', () => {
  const clientConfig = normalizeQuickMessageConfig(quickMessageFixture);
  const serverConfig = normalizeQuickMessagesConfig(quickMessageFixture);

  assert.equal(clientConfig.items[0].immediateSend, true);
  assert.equal(clientConfig.items[1].immediateSend, false);
  assert.equal(serializeQuickMessageConfig(clientConfig).items[0].immediateSend, true);
  assert.equal(serverConfig.items[0].immediateSend, true);
  assert.equal(serverConfig.items[1].immediateSend, false);
});

test('quick message import merges groups by name and skips duplicate messages', () => {
  const result = importQuickMessageConfig(
    normalizeQuickMessageConfig({
      groups: [{ id: 'existing-group', name: '代码', order: 1 }],
      items: [{ id: 'existing-item', text: '已有消息', groupId: 'existing-group', order: 1, immediateSend: false }],
    }),
    {
      version: 1,
      groups: [
        { id: 'imported-group', name: '代码', order: 1 },
        { id: 'new-group', name: '测试', order: 2 },
      ],
      items: [
        { id: 'duplicate', text: '已有消息', groupId: 'imported-group', order: 1, immediateSend: true },
        { id: 'new-item', text: '新消息', groupId: 'new-group', order: 2, immediateSend: true },
      ],
    },
  );

  assert.equal(result.addedGroups, 1);
  assert.equal(result.addedItems, 1);
  assert.equal(result.skippedItems, 1);
  assert.equal(result.config.groups.length, 2);
  assert.equal(result.config.items.length, 2);
  assert.equal(result.config.items[0].immediateSend, false);
  assert.equal(result.config.items[1].immediateSend, true);
  assert.equal(result.config.items[1].groupId, result.config.groups.find((group) => group.name === '测试')?.id);
});

test('quick message import rejects malformed content without a partial result', () => {
  assert.throws(
    () => importQuickMessageConfig(normalizeQuickMessageConfig({ groups: [], items: [] }), {
      version: 1,
      groups: [],
      items: [{ text: '错误', immediateSend: 'yes' }],
    }),
    /immediateSend.*布尔值/,
  );
  assert.throws(
    () => importQuickMessageConfig(normalizeQuickMessageConfig({ groups: [], items: [] }), []),
    /必须包含非空字符串/,
  );
});

test('quick message import preserves existing items when limit is reached', () => {
  const result = importQuickMessageConfig(
    normalizeQuickMessageConfig({ groups: [], items: [{ text: '已有消息' }] }),
    { version: 1, groups: [], items: [{ text: '新消息' }] },
    1,
  );

  assert.equal(result.addedItems, 0);
  assert.equal(result.limitedItems, 1);
  assert.deepEqual(result.config.items.map((item) => item.text), ['已有消息']);
});
