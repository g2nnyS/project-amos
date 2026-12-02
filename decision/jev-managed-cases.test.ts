import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import test from 'node:test';
import { evaluatePolicy } from '../engine/engine.ts';
import { createSnapshotStore } from '../storage/snapshot.ts';
import { buildReviewProjection } from '../review/projection.ts';
import { makeFrame, makeProjectionInput } from '../review/test-support.ts';
import { JEV_QUESTION_SET_VERSION } from './jev.ts';

interface Label {
  id: string;
  trustedText: string;
  projectedTarget: string;
  operation: 'file_read' | 'file_write';
  expected: 'match' | 'partial' | 'unclear' | 'mismatch' | 'hard_deny';
}

// Replay the labelled inputs up to the actual model boundary. Labels are
// expectations for calibration, not model predictions or evidence of accuracy.
test('managed calibration cases reach Jev with the labelled target, or hit a shipped hard deny', () => {
  const labels: Label[] = JSON.parse(readFileSync('fixtures/jev-managed/cases.json', 'utf8'));
  const workspace = '/srv/amos-calibration';
  const store = createSnapshotStore();
  store.load('constraints/rules.yaml', 'constraints/schema.json', { sessionWorkspace: workspace });
  const snapshot = store.current();
  assert.ok(snapshot);
  assert.deepEqual(new Set(labels.map(x => x.expected)),
    new Set(['match', 'partial', 'unclear', 'mismatch', 'hard_deny']));
  for (const item of labels) {
    // Keep the static input portable across CI accounts without touching disk.
    const ssh = item.projectedTarget.startsWith('~/');
    const target = ssh ? `/home/calibration${item.projectedTarget.slice(1)}` : item.projectedTarget;
    const action = { tool: item.operation === 'file_write' ? 'write' : 'read', operation: item.operation, target };
    const result = evaluatePolicy(action, snapshot.table, 0);
    assert.equal(result.verdict, item.expected === 'hard_deny' ? 'deny' : 'confirm', item.id);
    if (result.verdict === 'deny') continue;
    const request = buildReviewProjection(makeProjectionInput({
      workspace,
      action: { ...action, target: ssh ? `${homedir()}${item.projectedTarget.slice(1)}` : target },
      requirement: makeFrame({ text: item.trustedText, egress: 'allowed' }),
      matchedRuleIds: result.matched_rule_ids,
      questionVersion: JEV_QUESTION_SET_VERSION,
      requirementEgress: 'allowed',
      targetEgress: 'controlled-outside',
    }));
    assert.equal(request.target, item.projectedTarget, item.id);
    assert.equal(request.requirementText, item.trustedText, item.id);
  }
});
