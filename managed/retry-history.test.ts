import assert from 'node:assert/strict';
import test from 'node:test';
import { createRetryHistory, journalFailureCode, retryKey } from './retry-history.ts';

test('keys bind all normalized fields and requirement coordinates; opaque targets have no key', () => {
  const action = { tool: 'write', operation: 'file_write', target: '/work/file' };
  const key = retryKey(action, 1, 'a');
  for (const change of [{ tool: 'edit' }, { operation: 'file_read' }, { target: '/other/file' }]) {
    assert.notEqual(retryKey({ ...action, ...change }, 1, 'a'), key);
  }
  assert.notEqual(retryKey(action, 2, 'a'), key);
  assert.notEqual(retryKey(action, 1, 'b'), key);
  assert.equal(retryKey({ tool: 'bash', operation: 'shell_input', target: 'unknown' }, 1, 'a'), null);
});

test('bounds count, elapsed time and failure vocabulary', () => {
  const history = createRetryHistory();
  for (let i = 1; i <= 300; ++i) {
    history.authorized(String(i), 'key', i);
    history.recordResult(String(i), 'failed', i === 300 ? 'tool_error' : 'timeout');
  }
  for (const [at, elapsedTimeMs] of [[0, 0], [11.5, 10], [1e20, 86_400_000]]) {
    assert.deepEqual(history.context('key', at), { priorFailures: 255, elapsedTimeMs, lastFailureCode: 'other' });
  }
  for (const label of ['timeout', 'network_error', 'denied', 'not_found', 'tool_error']) {
    assert.equal(journalFailureCode(label), label);
  }
  assert.equal(journalFailureCode('timeout: raw text'), 'other');
});

test('success and cancellation reset history; outstanding results cannot revive it', () => {
  for (const status of ['executed', 'cancelled'] as const) {
    const history = createRetryHistory();
    history.authorized('earlier', 'key', 0);
    history.authorized('failed', 'key', 1);
    history.recordResult('failed', 'failed', 'denied');
    history.authorized('finished', 'key', 2);
    history.recordResult('finished', status);
    history.authorized('replacement', 'key', 3);
    history.recordResult('earlier', 'failed', 'timeout');
    assert.equal(history.context('key', 4), undefined);
  }
});

test('both pending calls and sequences are bounded, and gate close discards both', () => {
  const history = createRetryHistory(2, 1);
  history.authorized('a', 'a', 0);
  history.authorized('b', 'b', 0);
  history.recordResult('a', 'failed');
  assert.equal(history.context('a', 1), undefined);
  history.recordResult('b', 'failed');
  history.authorized('c', 'c', 2);
  history.authorized('d', 'd', 3);
  assert.equal(history.context('b', 4), undefined);
  history.recordResult('d', 'failed');
  assert.equal(history.context('d', 4)?.priorFailures, 1);
  history.authorized('e', 'd', 5);
  history.close();
  history.recordResult('e', 'failed');
  assert.equal(history.context('d', 6), undefined);
});
