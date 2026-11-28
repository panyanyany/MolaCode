import assert from 'node:assert/strict';
import test from 'node:test';

import { isEventWithinPanel } from '../../src/ui/panel-click';

// 模拟调试面板节点与被同步重建摘除的分组标签节点。
const panelNode = { id: 'session-debug-panel' };
const detachedTabNode = { id: 'session-debug-tab-connection' };

test('composedPath 优先：target 被重建摘除后仍判定为面板内点击', () => {
  // 回归：分组标签点击处理器同步 innerHTML 重建标签条，点击冒泡到 document 时
  // target 已是游离节点，closest('#session-debug-panel') 返回 null，
  // 旧判定误把面板内点击当成面板外点击，导致整个调试面板被收起。
  const event = {
    composedPath: () => [detachedTabNode, panelNode, { id: 'body' }],
  };
  assert.equal(isEventWithinPanel(event, false, 'session-debug-panel'), true);
});

test('composedPath 不含面板时判定为面板外点击', () => {
  const event = {
    composedPath: () => [detachedTabNode, { id: 'body' }],
  };
  assert.equal(isEventWithinPanel(event, false, 'session-debug-panel'), false);
});

test('不支持 composedPath 时回退到 closest 结果', () => {
  assert.equal(isEventWithinPanel({}, true, 'session-debug-panel'), true);
  assert.equal(isEventWithinPanel({}, false, 'session-debug-panel'), false);
  // composedPath 返回空数组时同样走 closest 兜底。
  assert.equal(isEventWithinPanel({ composedPath: () => [] }, true, 'session-debug-panel'), true);
});
