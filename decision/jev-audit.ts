/**
 * Jev assessment audit and traceability layer.
 *
 * Every Jev decision is now fully traceable:
 * - What question was asked (with digests for redaction)
 * - What response came back (complete, verbatim)
 * - How it was interpreted (thresholds and logic, step by step)
 * - Why it succeeded or failed (failing check identified)
 *
 * This enables offline replay, debugging, and policy refinement.
 */

export const JEV_AUDIT_FORMAT = 'amos-jev-audit' as const;
export const JEV_AUDIT_VERSION = 1 as const;

/**
 * Request state before sending to Jev provider.
 * Includes what we asked, the context boundaries, and digests for verification.
 */
export interface JevAuditRequest {
  readonly format: typeof JEV_AUDIT_FORMAT;
  readonly version: typeof JEV_AUDIT_VERSION;
  readonly assessmentId: string;
  readonly timestamp: number;
  readonly questionVersion: string;
  readonly policyDigest: string;

  // Redacted context (hashes, not values)
  readonly requirementDigest: string;
  readonly actionDigest: string;
  readonly snapshotDigest: string;

  // What was actually in the payload sent to Jev (by field name, not value)
  readonly payload: {
    readonly questionVersion: string;
    readonly questions: readonly string[];
    readonly requirementDigest: string;
    readonly actionDigest: string;
    readonly snapshotDigest: string;
  };
}

/**
 * Response from Jev provider, verbatim.
 * This is the ground truth for understanding a decision.
 */
export interface JevAuditResponse {
  readonly format: typeof JEV_AUDIT_FORMAT;
  readonly version: typeof JEV_AUDIT_VERSION;
  readonly assessmentId: string;
  readonly timestamp: number;
  readonly responseCode: number;

  // Complete response body (before interpretation)
  readonly rawResponse: {
    readonly intent: 'feature' | 'fix' | 'refactor' | 'docs' | 'chore';
    readonly requirementMatch: 'match' | 'partial' | 'mismatch' | 'unclear';
    readonly sensitiveArea: boolean;
    readonly irreversible: boolean;
    readonly riskScore: number;
    readonly confidence: number;
    readonly requiresReview: boolean;
    readonly model: string;
    readonly reasoning?: string;
  };

  // Errors during response handling
  readonly error?: {
    readonly code: string;
    readonly message: string;
  };
}

/**
 * Interpretation: how the response was mapped to thresholds and verdicts.
 * This is where human policy meets Jev output.
 */
export interface JevAuditInterpretation {
  readonly format: typeof JEV_AUDIT_FORMAT;
  readonly version: typeof JEV_AUDIT_VERSION;
  readonly assessmentId: string;
  readonly timestamp: number;

  // Policy thresholds used
  readonly thresholds: {
    readonly minConfidence: number;
    readonly maxRisk: number;
    readonly sensitiveArea: number;
    readonly irreversible: number;
    readonly nearThresholdMargin: number;
  };

  // Retry adjustments (if applicable)
  readonly retryAdjustments?: {
    readonly previousAttempts: number;
    readonly confidenceReduction: number;
    readonly reason: string;
  };

  // Step-by-step decision logic
  readonly checks: readonly {
    readonly name: string;
    readonly expected: boolean | number;
    readonly actual: boolean | number;
    readonly passed: boolean;
    readonly weight: 'critical' | 'major' | 'minor';
  }[];

  // Final verdict
  readonly verdict: {
    readonly status: 'approved' | 'denied';
    readonly primaryReason: string;
    readonly failingCheck?: string;
  };

  // Confidence and risk scores after all adjustments
  readonly finalScores: {
    readonly confidence: number;
    readonly risk: number;
    readonly adjustedForRetry: boolean;
  };
}

/**
 * Complete audit trail for one Jev assessment, all three phases.
 */
export interface JevAuditRecord {
  readonly format: typeof JEV_AUDIT_FORMAT;
  readonly version: typeof JEV_AUDIT_VERSION;
  readonly assessmentId: string;
  readonly sessionId: string;
  readonly projectId: string;

  // Three phases of a decision
  readonly request: JevAuditRequest;
  readonly response: JevAuditResponse;
  readonly interpretation: JevAuditInterpretation;

  // Operational metadata
  readonly startedAt: number;
  readonly completedAt: number;
  readonly durationMs: number;
}

/**
 * Context snapshot for offline inspection in console.
 * Maps digests back to their actual values (redacted at console level).
 */
export interface JevAuditContextSnapshot {
  readonly assessmentId: string;
  readonly requirementDigest: string;
  readonly requirement?: unknown;
  readonly actionDigest: string;
  readonly action?: unknown;
  readonly snapshotDigest: string;
}

/**
 * Interface for recording Jev decisions.
 * Implementations can write to journal, database, or syslog.
 */
export interface AuditedReviewLog {
  /**
   * Append a complete assessment record.
   * Must be atomic and idempotent on the assessmentId.
   */
  append(record: JevAuditRecord): Promise<void>;

  /**
   * Query assessments by criteria.
   */
  search(query: {
    readonly sessionId?: string;
    readonly projectId?: string;
    readonly status?: 'approved' | 'denied';
    readonly after?: number;
    readonly before?: number;
    readonly limit?: number;
  }): Promise<JevAuditRecord[]>;

  /**
   * Get one assessment by ID.
   */
  get(assessmentId: string): Promise<JevAuditRecord | null>;

  /**
   * Get context snapshot for offline replay.
   */
  getContext(assessmentId: string): Promise<JevAuditContextSnapshot | null>;
}

/**
 * Create an audit ID.
 */
export function createAssessmentId(): string {
  const now = Date.now();
  const rand = Math.random().toString(36).slice(2, 8);
  return `jev-${now}-${rand}`;
}
