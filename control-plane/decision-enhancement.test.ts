/**
 * Decision-enhancement integration suite.
 *
 * Drives the public managed gate and the public Jev reviewer. Harness cases use
 * a small fake reviewer to observe the projection produced by real gate calls;
 * reviewer cases call the real reviewer with provider facts and rule/retry
 * guidance.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

import { createProjectActivationCompiler } from '../activation/compiler.ts';
import { createActivationRuntime } from '../activation/runtime.ts';
import {
  entry,
  injection,
  options as compilerOptions,
  project as projectInput,
} from '../activation/test-support.ts';
import type { VersionedRule } from '../activation/types.ts';
import { JEV_QUESTION_SET_VERSION } from '../decision/jev.ts';
import {
  createRequirementFrame,
  requirementFrameDigest,
  type RequirementFrame,
} from '../decision/requirement.ts';
import type { AssessmentFacts, AssessmentProvider } from '../decision/types.ts';
import { createHarnessGate, type HarnessRequirementState } from '../managed/harness.ts';
import type { CalibrationEvidence, ReviewerPolicy } from '../review/calibration.ts';
import {
  createJevManagedReviewer,
  type ManagedReviewFacts,
  type ManagedSemanticReviewer,
} from '../review/jev-reviewer.ts';
import {
  buildReviewProjection,
  type ReviewProjection,
  type ReviewProjectionInput,
} from '../review/projection.ts';
import {
  makeEvidence,
  makeFrame,
  makePolicy,
  makeProjectionInput,
  MODEL,
  NOW,
  POLICY_DIGEST,
} from '../review/test-support.ts';

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const QUESTION_VERSION = JEV_QUESTION_SET_VERSION;
const GATE_NOW = 1_700_000_000_000;
const REVIEW_DEADLINE = NOW + 30_000;

function digest(char: string): string {
  return `sha256:${char.repeat(64)}`;
}

function makeRequirement(
  overrides: Partial<Parameters<typeof createRequirementFrame>[0]> = {},
): RequirementFrame {
  return createRequirementFrame({
    frame_id: 'rf_decision',
    session_id: 'ses_decision',
    source: 'user_message',
    user_turn_digest: digest('1'),
    egress: 'allowed',
    text: 'Update the confirm fixture during the task',
    declared_scope: ['src'],
    captured_at: '2026-11-01T00:00:00.000Z',
    ...overrides,
  });
}

function ready(requirement: RequirementFrame): HarnessRequirementState {
  return {
    status: 'ready',
    frame: requirement,
    version: 1,
    digest: requirementFrameDigest(requirement),
  };
}

interface Fixture {
  readonly workspace: string;
  readonly auditPath: string;
  readonly runtime: ReturnType<typeof createActivationRuntime>;
}

function createFixture(
  rules: VersionedRule[],
  selected: Array<{ id: string; version: 1 }>,
  overrides: {
    projectId?: string;
    mandatoryRuleRefs?: Array<{ id: string; version: number }>;
    advisoryBaselineRuleIds?: string[];
  } = {},
): Fixture {
  const root = mkdtempSync(join('/tmp/opencode', 'amos-decision-enhancement-'));
  roots.push(root);
  const workspace = join(root, 'workspace');
  mkdirSync(join(workspace, 'src'), { recursive: true });
  mkdirSync(join(root, 'audit'), { recursive: true });
  const base = compilerOptions();
  const projectId = overrides.projectId ?? 'decision-enhancement';
  const compiler = createProjectActivationCompiler({
    ...base,
    rules: [...base.rules, ...rules],
    ...(overrides.mandatoryRuleRefs === undefined
      ? {}
      : { mandatoryRuleRefs: overrides.mandatoryRuleRefs }),
  });
  const snapshot = compiler.compile(
    projectInput({
      projectId,
      workspace,
      selectedRuleRefs: selected,
      ...(overrides.advisoryBaselineRuleIds === undefined
        ? {}
        : { advisoryBaselineRuleIds: overrides.advisoryBaselineRuleIds }),
    }),
  );
  const runtime = createActivationRuntime(snapshot, { projectId, workspace });
  const auditPath = join(root, 'audit', 'managed.jsonl');
  writeFileSync(auditPath, '', { mode: 0o600 });
  return { workspace, auditPath, runtime };
}

function writeRule(
  id: string,
  onHit: 'deny' | 'confirm',
  file: string,
  overrides: Record<string, unknown> = {},
): VersionedRule {
  return entry(id, {
    level: 1,
    on_hit: onHit,
    predicate: [
      { op: 'op_in', args: { operations: ['file_write'] } },
      { op: 'target_glob', args: { patterns: [`\${SESSION_WORKSPACE}/${file}`] } },
    ],
    ...overrides,
  });
}

interface FakeGateReviewer {
  readonly reviewer: ManagedSemanticReviewer;
  calls: number;
  readonly projections: ReviewProjection[];
}

function makeGateReviewer(requirement: RequirementFrame): FakeGateReviewer {
  const fake: FakeGateReviewer = {
    calls: 0,
    projections: [],
    reviewer: {
      model: MODEL,
      questionVersion: QUESTION_VERSION,
      async review(request) {
        fake.calls += 1;
        fake.projections.push(request.projection);
        const facts: ManagedReviewFacts = {
          model: MODEL,
          questionVersion: QUESTION_VERSION,
          policyDigest: POLICY_DIGEST,
          requirementDigest: requirementFrameDigest(requirement),
          actionDigest: request.projection.requestDigest,
          snapshotDigest: request.projection.snapshotDigest,
          risk: 0.1,
          confidence: 0.9,
          calibrationVersion: 1,
          calibrationDigest: digest('f'),
        };
        return { status: 'approved', code: 'approved', facts };
      },
    },
  };
  return fake;
}

function gatePolicy(): ReviewerPolicy {
  return {
    id: 'policy_decision',
    model: MODEL,
    questionVersion: QUESTION_VERSION,
    minConfidence: 0.7,
    maxRisk: 0.5,
    timeoutMs: 1_000,
    maxAttempts: 1,
    requirementEgress: 'allowed',
    targetEgress: 'workspace-relative',
    minimumCases: 2,
    maximumFalseAllowRate: 0,
    expiresAt: GATE_NOW + 60_000,
    policyDigest: POLICY_DIGEST,
  };
}

function createGate(
  fixture: Fixture,
  requirement: RequirementFrame,
  reviewer: FakeGateReviewer,
  now: () => number = () => GATE_NOW,
) {
  return createHarnessGate({
    activation: fixture.runtime,
    auditPath: fixture.auditPath,
    sessionId: 'ses_decision',
    requirement: ready(requirement),
    review: {
      reviewer: reviewer.reviewer,
      policy: gatePolicy(),
      ceilingDigest: digest('e'),
    },
    now,
  });
}

function gateCall(fixture: Fixture, id: string, file = 'src/confirm.ts') {
  return {
    callId: id,
    action: {
      tool: 'write',
      operation: 'file_write',
      target: join(fixture.workspace, file),
    },
  };
}

describe('managed gate confirm coverage and failure context', () => {
  test('an empty runtime and a no-match operation both enter the reviewer', async () => {
    const requirement = makeRequirement();

    const advice: VersionedRule = {
      id: 'advice-only',
      version: 1,
      rule: null,
      narrative: 'Advisory guidance without runtime enforcement.',
      provenance: {
        kind: 'guidance-pack-seed',
        sourceDigest: digest('a'),
        packId: 'decision-enhancement-pack',
        packVersion: 'v1',
        sourceRef: 'docs/guidance.md',
      },
      injection: { ...injection('typescript'), level: 2 },
    };
    const empty = createFixture(
      [advice],
      [{ id: 'advice-only', version: 1 }],
      { projectId: 'decision-empty', mandatoryRuleRefs: [], advisoryBaselineRuleIds: [] },
    );
    assert.equal(empty.runtime.execution('runtime').status, 'empty');

    const emptyReviewer = makeGateReviewer(requirement);
    const emptyGate = createGate(empty, requirement, emptyReviewer);
    const emptyResult = await emptyGate.preCall(
      gateCall(empty, 'call_empty_runtime', 'src/anything.ts'),
    );
    assert.equal(emptyResult.action, 'allow');
    assert.equal(emptyResult.code, 'approved');
    assert.equal(emptyResult.review, 'approved');
    assert.equal(emptyReviewer.calls, 1);
    assert.deepEqual(emptyResult.matchedRuleIds, []);
    emptyGate.close();

    const fixture = createFixture(
      [
        writeRule('confirm-write', 'confirm', 'src/confirm.ts'),
        writeRule('deny-write', 'deny', 'src/deny.ts'),
      ],
      [
        { id: 'confirm-write', version: 1 },
        { id: 'deny-write', version: 1 },
      ],
    );
    const reviewer = makeGateReviewer(requirement);
    const gate = createGate(fixture, requirement, reviewer);

    const noMatch = await gate.preCall(gateCall(fixture, 'call_no_match', 'src/other.ts'));
    assert.equal(noMatch.action, 'allow');
    assert.equal(noMatch.code, 'approved');
    assert.equal(noMatch.review, 'approved');
    assert.equal(reviewer.calls, 1);
    assert.deepEqual(noMatch.matchedRuleIds, []);
    assert.equal(reviewer.projections[0].matchedRulesContext, undefined);
    assert.equal(reviewer.projections[0].attemptContext, undefined);

    const denied = await gate.preCall(gateCall(fixture, 'call_deny', 'src/deny.ts'));
    assert.equal(denied.action, 'block');
    assert.equal(denied.code, 'denied');
    assert.equal(denied.review, 'not_required');
    assert.deepEqual(denied.matchedRuleIds, ['deny-write']);
    assert.equal(reviewer.calls, 1);
    gate.close();
  });

  test('real authorized failures surface as attemptContext on a later review', async () => {
    const requirement = makeRequirement();
    const fixture = createFixture(
      [writeRule('confirm-write', 'confirm', 'src/confirm.ts')],
      [{ id: 'confirm-write', version: 1 }],
    );
    const reviewer = makeGateReviewer(requirement);
    let clock = GATE_NOW;
    const gate = createGate(fixture, requirement, reviewer, () => clock);

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const id = `call_failure_${attempt}`;
      const result = await gate.preCall(gateCall(fixture, id));
      assert.equal(result.code, 'approved');
      assert.equal(gate.recordResult(id, 'failed', 'not_found'), true);
      clock += 100;
    }

    assert.equal(reviewer.calls, 3);
    assert.equal(
      Object.hasOwn(reviewer.projections[0] ?? {}, 'attemptContext'),
      false,
    );

    const fourth = await gate.preCall(gateCall(fixture, 'call_failure_4'));
    assert.equal(fourth.code, 'approved');
    assert.equal(reviewer.calls, 4);
    assert.deepEqual(reviewer.projections[3]?.attemptContext, {
      priorFailures: 3,
      lastFailureCode: 'not_found',
      elapsedTimeMs: 300,
    });
    assert.equal(gate.recordResult('call_failure_4', 'executed'), true);
    gate.close();
  });

  test('a confirm match populates matched rule guidance', async () => {
    const requirement = makeRequirement();
    const fixture = createFixture(
      [
        writeRule('confirm-write', 'confirm', 'src/confirm.ts', {
          level: 2,
          policy_class: 'engineering',
          narrative: 'Agent writes a confirmed file during the task.',
        }),
      ],
      [{ id: 'confirm-write', version: 1 }],
    );
    const reviewer = makeGateReviewer(requirement);
    const gate = createGate(fixture, requirement, reviewer);

    const result = await gate.preCall(gateCall(fixture, 'call_confirm_rules'));
    assert.equal(result.code, 'approved');
    assert.equal(reviewer.calls, 1);
    assert.deepEqual(reviewer.projections[0]?.matchedRulesContext, [
      {
        id: 'confirm-write',
        narrative: 'Agent writes a confirmed file during the task.',
        policyClass: 'engineering',
        level: 2,
        onHit: 'confirm',
        enforcement: 'runtime',
      },
    ]);
    assert.equal(gate.recordResult('call_confirm_rules', 'executed'), true);
    gate.close();
  });
});

function userFrame(
  overrides: Partial<Parameters<typeof createRequirementFrame>[0]> = {},
): RequirementFrame {
  return makeFrame({ egress: 'allowed', ...overrides });
}

function makeProjection(
  requirement: RequirementFrame,
  overrides: Partial<ReviewProjectionInput> = {},
): ReviewProjection {
  return buildReviewProjection(
    makeProjectionInput({
      requirement,
      requirementEgress: 'allowed',
      questionVersion: QUESTION_VERSION,
      policyDigest: POLICY_DIGEST,
      deadline: REVIEW_DEADLINE,
      ...overrides,
    }),
  );
}

function makeCalibration(
  overrides: Partial<CalibrationEvidence> = {},
): CalibrationEvidence {
  return makeEvidence({
    questionVersion: QUESTION_VERSION,
    policyDigest: POLICY_DIGEST,
    ...overrides,
  });
}

function makeReviewPolicy(
  overrides: Partial<ReviewerPolicy> = {},
): ReviewerPolicy {
  return makePolicy({
    questionVersion: QUESTION_VERSION,
    requirementEgress: 'allowed',
    maxRisk: 0.35,
    minConfidence: 0.6,
    timeoutMs: 1_000,
    ...overrides,
  });
}

function makeProvider(facts: Partial<AssessmentFacts> = {}): AssessmentProvider {
  return {
    async assess(_action, _context, input) {
      return {
        intent: 'feature',
        requirementMatch: 'match',
        requirementFrameDigest: requirementFrameDigest(input.requirement),
        sensitiveArea: false,
        irreversible: false,
        riskScore: 0.1,
        confidence: 0.9,
        requiresReview: false,
        model: MODEL,
        ...facts,
      };
    },
  };
}

function makeReviewer(
  provider: AssessmentProvider,
  overrides: Partial<ReviewerPolicy> = {},
): ManagedSemanticReviewer {
  return createJevManagedReviewer({
    provider,
    policy: makeReviewPolicy(overrides),
    calibration: makeCalibration(),
    now: () => NOW,
  });
}

async function review(
  reviewer: ManagedSemanticReviewer,
  projection: ReviewProjection,
  requirement: RequirementFrame,
) {
  return reviewer.review({ projection, requirement, deterministicVerdict: 'confirm' });
}

function near(actual: number | undefined, expected: number): void {
  assert.ok(
    actual !== undefined && Math.abs(actual - expected) < 1e-9,
    `${String(actual)} !== ${expected}`,
  );
}

function ruleContext(
  id: string,
  policyClass: 'security' | 'engineering',
  level = 1,
  onHit: 'deny' | 'confirm' = 'confirm',
) {
  return {
    id,
    narrative: `Guidance for ${id}.`,
    policyClass,
    level,
    onHit,
    enforcement: 'runtime' as const,
  };
}

describe('Jev rule guidance and retry adjustments', () => {
  test('a baseline level-0 deny guidance entry is denied before thresholds', async () => {
    const requirement = userFrame();
    const projection = makeProjection(requirement, {
      matchedRulesContext: [ruleContext('baseline-protect', 'security', 0, 'deny')],
    });
    const reviewer = makeReviewer(makeProvider({ riskScore: 0.1 }));

    const outcome = await review(reviewer, projection, requirement);

    assert.equal(outcome.status, 'denied');
    assert.equal(outcome.code, 'baseline_violation');
    assert.notEqual(outcome.facts, null);
    near(outcome.facts?.confidence, 0.9);
  });

  test('a security rule raises risk by 0.3 and crosses the threshold', async () => {
    const requirement = userFrame();
    const projection = makeProjection(requirement, {
      matchedRulesContext: [ruleContext('security-rule', 'security')],
    });
    const reviewer = makeReviewer(makeProvider({ riskScore: 0.1 }));

    const outcome = await review(reviewer, projection, requirement);

    assert.equal(outcome.status, 'stopped');
    assert.equal(outcome.code, 'risk');
    near(outcome.facts?.risk, 0.4);
  });

  test('a transient engineering retry subtracts 0.2 risk and stays approved', async () => {
    const requirement = userFrame();
    const projection = makeProjection(requirement, {
      matchedRulesContext: [ruleContext('engineering-rule', 'engineering')],
      attemptContext: {
        priorFailures: 3,
        lastFailureCode: 'timeout',
        elapsedTimeMs: 1_200,
      },
    });
    const reviewer = makeReviewer(makeProvider({ riskScore: 0.5 }));

    const outcome = await review(reviewer, projection, requirement);

    assert.equal(outcome.status, 'approved');
    assert.equal(outcome.code, 'approved');
    near(outcome.facts?.risk, 0.3);
  });

  test('more than five non-transient failures subtract 0.2 confidence', async () => {
    const requirement = userFrame();
    const projection = makeProjection(requirement, {
      attemptContext: {
        priorFailures: 6,
        lastFailureCode: 'not_found',
        elapsedTimeMs: 5_000,
      },
    });
    const reviewer = makeReviewer(makeProvider({ riskScore: 0.1, confidence: 0.7 }));

    const outcome = await review(reviewer, projection, requirement);

    assert.equal(outcome.status, 'stopped');
    assert.equal(outcome.code, 'confidence');
    near(outcome.facts?.confidence, 0.5);
  });
});
