/**
 * Improvements to managed harness gating.
 *
 * Key changes:
 * 1. Snapshot verification: Check Ed25519 signature + TTL + nonce
 * 2. Complete Jev audit trail: Every decision recorded with reasoning
 * 3. Deterministic audit log: All operations in append-only chain
 * 4. Encrypted context: Requirement/action/snapshot stored securely
 */

import { readFileSync } from 'node:fs';
import {
  verifyAndExtractSnapshot,
  type SignedActivationSnapshot,
} from '../activation/signed-snapshot.ts';
import { JevAuditJournal } from '../decision/jev-audit-journal.ts';
import type { JevAuditContextSnapshot } from '../decision/jev-audit.ts';

export interface ImprovedHarnessGateOptions {
  // Existing
  readonly sessionId: string;
  readonly projectId: string;
  readonly auditPath: string;
  readonly workspace: string;

  // NEW: Path to signed activation snapshot
  readonly signedActivationPath: string;

  // NEW: Jev audit log
  readonly jevAuditLog: JevAuditJournal;

  // For anti-replay
  readonly seenNonces?: Set<string>;
}

export class ImprovedHarnessGate {
  private seenNonces = new Set<string>();
  private activationDigest: string | null = null;
  private epoch: number | null = null;

  constructor(private options: ImprovedHarnessGateOptions) {
    // Load and verify the signed snapshot
    this.loadAndVerifySnapshot();
  }

  private loadAndVerifySnapshot(): void {
    try {
      const fileContent = readFileSync(this.options.signedActivationPath, 'utf8');
      const signed = JSON.parse(fileContent) as SignedActivationSnapshot;

      // Verify signature + TTL + nonce
      const snapshot = verifyAndExtractSnapshot(signed, {
        seenNonces: this.options.seenNonces ?? this.seenNonces,
      });

      if (!snapshot) {
        throw new Error('snapshot_verification_failed');
      }

      this.activationDigest = snapshot.activationDigest;
      this.epoch = snapshot.epoch;
    } catch (err) {
      throw new Error(
        `Failed to load/verify activation snapshot: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * Before executing a tool call, record context for Jev audit trail.
   * This is called before Jev makes a decision.
   */
  async recordPreExecutionContext(
    assessmentId: string,
    action: { tool: string; operation: string; target: string },
    requirement: unknown,
    snapshotDigest: string,
  ): Promise<void> {
    const context: JevAuditContextSnapshot = {
      assessmentId,
      requirementDigest: '', // Will be computed by Jev
      requirement, // Redacted at console level
      actionDigest: '', // Will be computed by instrumented reviewer
      action,
      snapshotDigest,
    };

    await this.options.jevAuditLog.storeContext(context);
  }

  /**
   * Query Jev audit log for a session.
   * Used to understand why a decision was made.
   */
  async queryJevDecisions(query: {
    readonly sessionId?: string;
    readonly status?: 'approved' | 'denied';
    readonly after?: number;
  }) {
    return this.options.jevAuditLog.search({
      sessionId: this.options.sessionId,
      ...query,
    });
  }

  /**
   * Replay a Jev decision with different thresholds.
   * Used in console to understand impact of policy changes.
   */
  async replayJevDecision(assessmentId: string) {
    const record = await this.options.jevAuditLog.get(assessmentId);
    if (!record) {
      return null;
    }

    return {
      original: record.interpretation.verdict,
      originalThresholds: record.interpretation.thresholds,
      checks: record.interpretation.checks,
      response: record.response.rawResponse,
      // Console can apply different thresholds and re-interpret
    };
  }

  /**
   * Verify audit log integrity.
   */
  verifyAuditIntegrity(): boolean {
    return this.options.jevAuditLog.verifyIntegrity();
  }
}

/**
 * Example: How to use improved harness gate
 */
export async function exampleImprovedHarnessFlow() {
  const gate = new ImprovedHarnessGate({
    sessionId: 'sess-123',
    projectId: 'proj-456',
    auditPath: '/var/log/amos-audit',
    workspace: '/home/user/project',
    signedActivationPath: '/home/user/project/.pi/activation.json.signed',
    jevAuditLog: new JevAuditJournal({ auditDir: '/var/log/amos-audit' }),
  });

  // 1. Store context before Jev is called
  const assessmentId = 'jev-' + Date.now();
  await gate.recordPreExecutionContext(
    assessmentId,
    { tool: 'bash', operation: 'run', target: '/home/user/project/build.sh' },
    { intent: 'feature', scope: 'project' },
    'sha256:...',
  );

  // 2. Jev makes a decision (tracked automatically)
  // ...

  // 3. Query decisions in console
  const decisions = await gate.queryJevDecisions({
    sessionId: 'sess-123',
    status: 'approved',
  });

  for (const record of decisions) {
    console.log(`
      Assessment ${record.assessmentId}:
      - Risk: ${record.interpretation.finalScores.risk}
      - Confidence: ${record.interpretation.finalScores.confidence}
      - Verdict: ${record.interpretation.verdict.status}
      - Duration: ${record.durationMs}ms

      Checks:
      ${record.interpretation.checks
        .map((c) => `  - ${c.name}: ${c.passed ? 'PASS' : 'FAIL'} (expected ${c.expected}, got ${c.actual})`)
        .join('\n')}
    `);
  }

  // 4. Replay decision with different thresholds
  const replay = await gate.replayJevDecision(decisions[0].assessmentId);
  console.log('Original thresholds:', replay?.originalThresholds);
  console.log('Failing checks:', replay?.checks.filter((c) => !c.passed));
}
