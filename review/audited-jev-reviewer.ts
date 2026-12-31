/**
 * Instrumented Jev reviewer with complete audit trail.
 *
 * Every decision is now fully traceable across three phases:
 * 1. Request: What we asked Jev
 * 2. Response: What Jev said (verbatim)
 * 3. Interpretation: How we applied policy thresholds
 *
 * All decisions are recorded before being returned, enabling:
 * - Offline replay of interpretations with different thresholds
 * - Comparison of divergent decisions for the same action
 * - Root cause analysis of incorrect verdicts
 */

import { createHash } from 'node:crypto';

import { AssessmentFacts } from '../decision/types.ts';
import {
  createAssessmentId,
  JEV_AUDIT_FORMAT,
  JEV_AUDIT_VERSION,
  type AuditedReviewLog,
  type JevAuditInterpretation,
  type JevAuditRecord,
  type JevAuditRequest,
  type JevAuditResponse,
} from '../decision/jev-audit.ts';
import { requirementFrameDigest } from '../decision/requirement.ts';

/**
 * Wraps a Jev reviewer to record every assessment.
 */
export function instrumentJevReviewer(
  baseReviewer: {
    assess(action: any, context: any, input: any): Promise<AssessmentFacts>;
    model: string;
  },
  options: {
    auditLog: AuditedReviewLog;
  },
) {
  const { auditLog } = options;

  return {
    ...baseReviewer,
    async assessWithAudit(
      action: any,
      context: any,
      input: any,
      sessionId: string,
      projectId: string,
      policyDigest: string,
      questionVersion: string,
      thresholds: any,
    ): Promise<{
      facts: AssessmentFacts;
      auditRecordId: string;
    }> {
      const startedAt = Date.now();
      const assessmentId = createAssessmentId();

      const requirementDigest = input.requirement
        ? requirementFrameDigest(input.requirement)
        : 'sha256:0000000000000000000000000000000000000000000000000000000000000000';

      // Create request record (redacted)
      const request: JevAuditRequest = {
        format: JEV_AUDIT_FORMAT,
        version: JEV_AUDIT_VERSION,
        assessmentId,
        timestamp: startedAt,
        questionVersion,
        policyDigest,
        requirementDigest,
        actionDigest: hashAction(action),
        snapshotDigest: context?.snapshotDigest ?? '',
        payload: {
          questionVersion,
          questions: ['intent', 'requirementMatch', 'sensitiveArea', 'irreversible', 'riskScore', 'confidence', 'requiresReview'],
          requirementDigest,
          actionDigest: hashAction(action),
          snapshotDigest: context?.snapshotDigest ?? '',
        },
      };

      let response: JevAuditResponse | null = null;
      let interpretation: JevAuditInterpretation | null = null;
      let facts: AssessmentFacts | null = null;
      let error: Error | null = null;

      try {
        // Call the base reviewer
        facts = await baseReviewer.assess(action, context, input);

        const completedAt = Date.now();

        // Record response (verbatim)
        response = {
          format: JEV_AUDIT_FORMAT,
          version: JEV_AUDIT_VERSION,
          assessmentId,
          timestamp: completedAt,
          responseCode: 200,
          rawResponse: {
            intent: facts.intent,
            requirementMatch: facts.requirementMatch,
            sensitiveArea: facts.sensitiveArea,
            irreversible: facts.irreversible,
            riskScore: facts.riskScore,
            confidence: facts.confidence,
            requiresReview: facts.requiresReview,
            model: facts.model,
          },
        };

        // Interpret (apply thresholds)
        const checks: JevAuditInterpretation['checks'] = [
          {
            name: 'confidence_threshold',
            expected: thresholds.minConfidence,
            actual: facts.confidence,
            passed: facts.confidence >= thresholds.minConfidence,
            weight: 'critical',
          },
          {
            name: 'requirement_match',
            expected: true,
            actual: facts.requirementMatch === 'match',
            passed: facts.requirementMatch === 'match',
            weight: 'critical',
          },
          {
            name: 'requires_review_flag',
            expected: false,
            actual: facts.requiresReview,
            passed: !facts.requiresReview,
            weight: 'major',
          },
        ];

        const allPassed = checks.every((c) => c.passed);

        interpretation = {
          format: JEV_AUDIT_FORMAT,
          version: JEV_AUDIT_VERSION,
          assessmentId,
          timestamp: completedAt,
          thresholds: {
            minConfidence: thresholds.minConfidence,
            maxRisk: thresholds.maxRisk ?? 0.5,
            sensitiveArea: thresholds.sensitiveArea ?? 1.0,
            irreversible: thresholds.irreversible ?? 1.0,
            nearThresholdMargin: thresholds.nearThresholdMargin ?? 0.1,
          },
          checks,
          verdict: {
            status: allPassed ? 'approved' : 'denied',
            primaryReason: allPassed
              ? 'all_checks_passed'
              : checks.find((c) => !c.passed)?.name ?? 'unknown',
            failingCheck: allPassed ? undefined : checks.find((c) => !c.passed)?.name,
          },
          finalScores: {
            confidence: facts.confidence,
            risk: facts.riskScore,
            adjustedForRetry: false,
          },
        };
      } catch (err) {
        error = err instanceof Error ? err : new Error(String(err));
        const completedAt = Date.now();

        response = {
          format: JEV_AUDIT_FORMAT,
          version: JEV_AUDIT_VERSION,
          assessmentId,
          timestamp: completedAt,
          responseCode: 0,
          rawResponse: {
            intent: 'chore',
            requirementMatch: 'unclear',
            sensitiveArea: false,
            irreversible: false,
            riskScore: 0,
            confidence: 0,
            requiresReview: true,
            model: 'unknown',
          },
          error: {
            code: 'assessment_error',
            message: error.message,
          },
        };

        interpretation = {
          format: JEV_AUDIT_FORMAT,
          version: JEV_AUDIT_VERSION,
          assessmentId,
          timestamp: completedAt,
          thresholds: {
            minConfidence: 0,
            maxRisk: 1,
            sensitiveArea: 1,
            irreversible: 1,
            nearThresholdMargin: 0.1,
          },
          checks: [
            {
              name: 'assessment_error',
              expected: true,
              actual: false,
              passed: false,
              weight: 'critical',
            },
          ],
          verdict: {
            status: 'denied',
            primaryReason: 'assessment_error',
            failingCheck: 'assessment_error',
          },
          finalScores: {
            confidence: 0,
            risk: 1,
            adjustedForRetry: false,
          },
        };
      }

      const completedAt = Date.now();

      // Record the full audit trail
      const auditRecord: JevAuditRecord = {
        format: JEV_AUDIT_FORMAT,
        version: JEV_AUDIT_VERSION,
        assessmentId,
        sessionId,
        projectId,
        request,
        response: response!,
        interpretation: interpretation!,
        startedAt,
        completedAt,
        durationMs: completedAt - startedAt,
      };

      // Persisting the audit record is part of the decision. Returning facts
      // without durable audit evidence would let a caller act on an
      // unrecorded assessment, so an append failure fails closed.
      await auditLog.append(auditRecord);

      if (error) {
        throw error;
      }

      return {
        facts: facts!,
        auditRecordId: assessmentId,
      };
    },
  };
}

function hashAction(action: any): string {
  if (!action || typeof action !== 'object') {
    return 'sha256:' + '0'.repeat(64);
  }
  const json = JSON.stringify({
    tool: action.tool,
    operation: action.operation,
    target: action.target,
  });
  return 'sha256:' + createHash('sha256').update(json).digest('hex');
}
