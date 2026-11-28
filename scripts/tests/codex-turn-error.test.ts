import assert from 'node:assert/strict';
import test from 'node:test';

import { classifyCodexTurnError, isTurnEndedError } from '../../srv/codex-turn-error';

test('Codex turn error classifies structured terminal errors', () => {
  assert.equal(classifyCodexTurnError({ code: 'STALE_TURN', message: 'stale' }), 'turn-stale');
  assert.equal(classifyCodexTurnError({ code: 'TURN_NOT_ACTIVE', message: 'inactive' }), 'turn-stale');
  assert.equal(isTurnEndedError({ code: 'TURN_NOT_FOUND', message: 'missing' }), true);
});

test('Codex turn error does not classify unrelated resource errors as turn errors', () => {
  assert.equal(classifyCodexTurnError({ code: 'RESOURCE_NOT_FOUND', message: 'resource not found' }), 'unknown');
  assert.equal(classifyCodexTurnError(new Error('request completed successfully')), 'unknown');
});

test('Codex turn error keeps unknown errors out of fallback', () => {
  assert.equal(classifyCodexTurnError({ code: 'INVALID_REQUEST', message: 'bad input' }), 'invalid-request');
  assert.equal(classifyCodexTurnError(new Error('unexpected failure')), 'unknown');
  assert.equal(isTurnEndedError(new Error('unexpected failure')), false);
});
