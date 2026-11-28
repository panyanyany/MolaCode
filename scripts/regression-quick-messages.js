#!/usr/bin/env node

function main() {
  const helperPath = require('path').join(__dirname, '..', 'srv', 'quick-messages.ts');
  const result = require('child_process').spawnSync('npx', ['tsx', '-e', `
    import assert from 'node:assert';
    import { normalizeQuickMessagesConfig } from ${JSON.stringify('file://' + helperPath)};
    const legacyArray = normalizeQuickMessagesConfig(['a', 'b', 'a']);
    assert.deepStrictEqual(legacyArray.groups, []);
    assert.deepStrictEqual(legacyArray.items.map((item) => item.text), ['a', 'b']);
    assert.strictEqual(legacyArray.items[0].groupId, null);
    const structured = normalizeQuickMessagesConfig({ groups: [{ id: 'grp-x', name: 'X', order: 2 }], items: [{ id: 'qm-x', text: 'hello', groupId: 'grp-x', order: 1 }, { text: 'bad', groupId: 'missing' }] });
    assert.strictEqual(structured.groups.length, 1);
    assert.strictEqual(structured.items[0].groupId, 'grp-x');
    assert.strictEqual(structured.items[1].groupId, null);
  `], { stdio: 'inherit' });
  if (result.status !== 0) process.exitCode = result.status || 1;
}

main();
