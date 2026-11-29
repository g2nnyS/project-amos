import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { createProjectActivationCompiler } from '../activation/compiler.ts';
import { createActivationRuntime } from '../activation/runtime.ts';
import {
  injection,
  options as compilerOptions,
  project as projectInput,
} from '../activation/test-support.ts';
import type { VersionedRule } from '../activation/types.ts';
import { createHarnessGate } from './harness.ts';

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const NOW = 1_700_000_000_000;

function emptyFixture() {
  const root = mkdtempSync(join('/tmp/opencode', 'amos-harness-retry-'));
  roots.push(root);
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(join(root, 'audit'), { recursive: true });
  const advice: VersionedRule = {
    id: 'retry-advice',
    version: 1,
    rule: null,
    narrative: 'Advisory-only project guidance.',
    provenance: {
      kind: 'guidance-pack-seed',
      sourceDigest: `sha256:${'a'.repeat(64)}`,
      packId: 'retry-pack',
      packVersion: 'v1',
      sourceRef: 'docs/guidance.md',
    },
    injection: { ...injection('typescript'), level: 2 },
  };
  const base = compilerOptions();
  const compiler = createProjectActivationCompiler({
    ...base,
    rules: [advice],
    mandatoryRuleRefs: [],
  });
  const snapshot = compiler.compile(
    projectInput({
      projectId: 'harness-retry',
      workspace,
      selectedRuleRefs: [{ id: 'retry-advice', version: 1 }],
      advisoryBaselineRuleIds: [],
    }),
  );
  const runtime = createActivationRuntime(snapshot, {
    projectId: 'harness-retry',
    workspace,
  });
  const auditPath = join(root, 'audit', 'managed.jsonl');
  writeFileSync(auditPath, '', { mode: 0o600 });
  return { workspace, runtime, auditPath };
}

function gate(fixture: ReturnType<typeof emptyFixture>) {
  return createHarnessGate({
    activation: fixture.runtime,
    auditPath: fixture.auditPath,
    sessionId: 'ses_retry',
    requirement: null,
    review: null,
    now: () => NOW,
  });
}

function call(id: string, target: string) {
  return {
    callId: id,
    action: { tool: 'write', operation: 'file_write', target },
  };
}

function journalResults(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.event === 'result');
}

test('preCall rejects caller-supplied retry history', async () => {
  const fixture = emptyFixture();
  const scoped = gate(fixture);

  const result = await scoped.preCall({
    ...call('call_extra', join(fixture.workspace, 'src/a.ts')),
    attemptContext: { priorFailures: 7, lastFailureCode: 'timeout', elapsedTimeMs: 30 },
  });

  assert.equal(result.action, 'block');
  assert.equal(result.code, 'invalid_call');
  assert.deepEqual(journalResults(fixture.auditPath), []);
  scoped.close();
});

test('recordResult journal codes stay in the fixed set', async () => {
  const fixture = emptyFixture();
  const scoped = gate(fixture);
  const target = join(fixture.workspace, 'src/a.ts');

  assert.equal((await scoped.preCall(call('call_unknown', target))).action, 'allow');
  assert.equal(scoped.recordResult('call_unknown', 'failed', 'EACCES'), true);

  assert.equal((await scoped.preCall(call('call_pi', target))).action, 'allow');
  assert.equal(scoped.recordResult('call_pi', 'failed', 'tool_error'), true);

  assert.equal((await scoped.preCall(call('call_timeout', target))).action, 'allow');
  assert.equal(scoped.recordResult('call_timeout', 'failed', 'timeout'), true);

  assert.equal((await scoped.preCall(call('call_executed', target))).action, 'allow');
  assert.equal(scoped.recordResult('call_executed', 'executed', 'EACCES'), true);

  assert.equal((await scoped.preCall(call('call_cancelled', target))).action, 'allow');
  assert.equal(scoped.recordResult('call_cancelled', 'cancelled', 'EACCES'), true);

  assert.equal(scoped.recordResult('call_unknown', 'executed'), false);
  scoped.close();
  assert.equal(scoped.recordResult('call_pi', 'executed'), false);

  const results = journalResults(fixture.auditPath);
  assert.equal(results[0].code, 'other');
  assert.equal(results[1].code, 'tool_error');
  assert.equal(results[2].code, 'timeout');
  assert.equal(results[3].code, undefined);
  assert.equal(results[4].status, 'failed');
  assert.equal(results[4].code, undefined);
});
