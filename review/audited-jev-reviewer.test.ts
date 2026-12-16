import assert from 'node:assert/strict';
import test from 'node:test';

import type { AssessmentFacts } from '../decision/types.ts';
import type {
  AuditedReviewLog,
  JevAuditRecord,
} from '../decision/jev-audit.ts';
import { instrumentJevReviewer } from './audited-jev-reviewer.ts';

const ACTION = { tool: 'edit', operation: 'write', target: '/ws/src/a.ts' };
const THRESHOLDS = { minConfidence: 0.7 };

function facts(overrides: Partial<AssessmentFacts> = {}): AssessmentFacts {
  return {
    intent: 'feature',
    requirementMatch: 'match',
    requirementFrameDigest: `sha256:${'1'.repeat(64)}`,
    sensitiveArea: false,
    irreversible: false,
    riskScore: 0.1,
    confidence: 0.9,
    requiresReview: false,
    model: 'jev-test',
    ...overrides,
  };
}

function makeAuditLog(options: {
  readonly appendError?: Error;
} = {}): {
  readonly log: AuditedReviewLog;
  readonly records: JevAuditRecord[];
} {
  const records: JevAuditRecord[] = [];
  const log: AuditedReviewLog = {
    async append(record) {
      if (options.appendError !== undefined) throw options.appendError;
      records.push(record);
    },
    async search() {
      return records;
    },
    async get(assessmentId) {
      return records.find((record) => record.assessmentId === assessmentId) ?? null;
    },
    async getContext() {
      return null;
    },
  };
  return { log, records };
}

function audited(
  assess: () => Promise<AssessmentFacts>,
  log: AuditedReviewLog,
) {
  return instrumentJevReviewer(
    { assess: () => assess(), model: 'jev-test' },
    { auditLog: log },
  );
}

interface AuditedReviewer {
  assessWithAudit(
    action: unknown,
    context: unknown,
    input: unknown,
    sessionId: string,
    projectId: string,
    policyDigest: string,
    questionVersion: string,
    thresholds: { minConfidence: number },
  ): Promise<{ facts: AssessmentFacts; auditRecordId: string }>;
}

async function assessWithAudit(
  reviewer: AuditedReviewer,
  input: unknown = {},
): Promise<{ facts: AssessmentFacts; auditRecordId: string }> {
  return reviewer.assessWithAudit(
    ACTION,
    {},
    input,
    'ses_1',
    'proj_1',
    `sha256:${'d'.repeat(64)}`,
    'jev-questions/v3',
    THRESHOLDS,
  );
}

test('successful Jev assessment is only returned after its audit record is appended', async () => {
  const { log, records } = makeAuditLog();
  const expected = facts();
  const reviewer = audited(async () => expected, log);

  const result = await assessWithAudit(reviewer);

  assert.deepEqual(result.facts, expected);
  assert.equal(records.length, 1);
  assert.equal(records[0].assessmentId, result.auditRecordId);
  assert.equal(records[0].sessionId, 'ses_1');
  assert.equal(records[0].projectId, 'proj_1');
  assert.equal(records[0].interpretation.verdict.status, 'approved');
  assert.equal(records[0].response.rawResponse.model, 'jev-test');
});

test('Jev audit append failure fails closed and returns no assessment facts', async () => {
  const { log } = makeAuditLog({
    appendError: new Error('audit_store_unavailable'),
  });
  const reviewer = audited(async () => facts(), log);

  await assert.rejects(
    () => assessWithAudit(reviewer),
    /audit_store_unavailable/,
  );
});

test('Jev reviewer failure is audited and then rethrown', async () => {
  const { log, records } = makeAuditLog();
  const reviewer = audited(async () => {
    throw new Error('provider_failed');
  }, log);

  await assert.rejects(() => assessWithAudit(reviewer), /provider_failed/);
  assert.equal(records.length, 1);
  assert.equal(records[0].interpretation.verdict.status, 'denied');
  assert.equal(records[0].response.error?.code, 'assessment_error');
});
