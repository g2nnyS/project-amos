import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import {
  appendFileSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  generateConsoleKeypair,
  generateNonce,
  signActivationSnapshot,
  verifyAndExtractSnapshot,
  type ActivationSnapshot,
} from '../activation/signed-snapshot.ts';
import { JevAuditJournal } from '../decision/jev-audit-journal.ts';
import {
  JEV_AUDIT_FORMAT,
  JEV_AUDIT_VERSION,
  createAssessmentId,
  type JevAuditRecord,
} from '../decision/jev-audit.ts';

describe('activation snapshots and Jev audit records', () => {
  describe('snapshot signing and verification', () => {
    it('signs a snapshot and verifies it successfully', () => {
      const { publicKey, privateKey } = generateConsoleKeypair();

      const snapshot: ActivationSnapshot = {
        format: 'amos-activation',
        version: 1,
        activationDigest: 'sha256:abc123',
        epoch: 1,
        projectId: 'proj-1',
        workspace: '/home/user/proj',
        execution: {
          digest: 'sha256:def456',
          status: 'ready',
          workspace: '/home/user/proj',
          rules: [
            {
              id: 'deny-write',
              on_hit: 'deny',
              policy_class: 'security',
            },
          ],
        },
      };

      const signed = signActivationSnapshot(snapshot, {
        privateKey,
        publicKey,
        ttlMs: 60_000,
        nonce: generateNonce(),
      });

      assert.equal(signed.format, 'amos-signed-activation');
      assert.equal(signed.version, 1);
      assert(signed.signature.length > 0);

      // Verify it
      const verified = verifyAndExtractSnapshot(signed);
      assert(verified);
      assert.equal(verified.activationDigest, 'sha256:abc123');
    });

    it('rejects a snapshot with an invalid signature', () => {
      const { publicKey } = generateConsoleKeypair();
      const { privateKey: wrongKey } = generateConsoleKeypair();

      const snapshot: ActivationSnapshot = {
        format: 'amos-activation',
        version: 1,
        activationDigest: 'sha256:abc123',
        epoch: 1,
        projectId: 'proj-1',
        workspace: '/home/user/proj',
        execution: {
          digest: 'sha256:def456',
          status: 'ready',
          workspace: '/home/user/proj',
          rules: [],
        },
      };

      const signed = signActivationSnapshot(snapshot, {
        privateKey: wrongKey,
        publicKey, // Wrong key: signed with wrongKey, verifying with publicKey
        ttlMs: 60_000,
        nonce: generateNonce(),
      });

      // Verification should fail
      const verified = verifyAndExtractSnapshot(signed);
      assert.equal(verified, null);
    });

    it('rejects an expired snapshot', () => {
      const { publicKey, privateKey } = generateConsoleKeypair();

      const snapshot: ActivationSnapshot = {
        format: 'amos-activation',
        version: 1,
        activationDigest: 'sha256:abc123',
        epoch: 1,
        projectId: 'proj-1',
        workspace: '/home/user/proj',
        execution: {
          digest: 'sha256:def456',
          status: 'ready',
          workspace: '/home/user/proj',
          rules: [],
        },
      };

      const signed = signActivationSnapshot(snapshot, {
        privateKey,
        publicKey,
        ttlMs: 1, // 1ms TTL
        nonce: generateNonce(),
      });

      // Inject the clock at the exact expiry boundary instead of sleeping.
      const verified = verifyAndExtractSnapshot(signed, {
        now: () => signed.issuedAt + signed.ttlMs,
      });
      assert.equal(verified, null, 'expired snapshot should be rejected');
    });

    it('prevents replay attacks with nonce tracking', () => {
      const { publicKey, privateKey } = generateConsoleKeypair();
      const nonce = generateNonce();

      const snapshot: ActivationSnapshot = {
        format: 'amos-activation',
        version: 1,
        activationDigest: 'sha256:abc123',
        epoch: 1,
        projectId: 'proj-1',
        workspace: '/home/user/proj',
        execution: {
          digest: 'sha256:def456',
          status: 'ready',
          workspace: '/home/user/proj',
          rules: [],
        },
      };

      const signed = signActivationSnapshot(snapshot, {
        privateKey,
        publicKey,
        ttlMs: 60_000,
        nonce, // Same nonce for both attempts
      });

      const seenNonces = new Set<string>();

      // First use: success
      const first = verifyAndExtractSnapshot(signed, { seenNonces });
      assert(first);
      assert(seenNonces.has(nonce));

      // Second use: rejected (nonce already seen)
      const second = verifyAndExtractSnapshot(signed, { seenNonces });
      assert.equal(second, null, 'replay of same nonce should be rejected');
    });
  });

  describe('jev audit journal', () => {
    function makeJournal(t: TestContext): {
      tempDir: string;
      journal: JevAuditJournal;
    } {
      const tempDir = mkdtempSync(join(tmpdir(), 'amos-audit-'));
      t.after(() => rmSync(tempDir, { recursive: true, force: true }));
      return { tempDir, journal: new JevAuditJournal({ auditDir: tempDir }) };
    }

    function makeAuditRecord(
      options: {
        sessionId?: string;
        startedAt?: number;
        approved?: boolean;
      } = {},
    ): JevAuditRecord {
      const assessmentId = createAssessmentId();
      const startedAt = options.startedAt ?? Date.now();
      const approved = options.approved ?? true;
      const status = approved ? 'approved' : 'denied';
      const confidence = approved ? 0.9 : 0.5;

      return {
        format: JEV_AUDIT_FORMAT,
        version: JEV_AUDIT_VERSION,
        assessmentId,
        sessionId: options.sessionId ?? 'sess-1',
        projectId: 'proj-1',
        startedAt,
        completedAt: startedAt + 100,
        durationMs: 100,
        request: {
          format: JEV_AUDIT_FORMAT,
          version: JEV_AUDIT_VERSION,
          assessmentId,
          timestamp: startedAt,
          questionVersion: 'jev-questions/v3',
          policyDigest: 'sha256:policy',
          requirementDigest: 'sha256:req',
          actionDigest: 'sha256:action',
          snapshotDigest: 'sha256:snapshot',
          payload: {
            questionVersion: 'jev-questions/v3',
            questions: [],
            requirementDigest: 'sha256:req',
            actionDigest: 'sha256:action',
            snapshotDigest: 'sha256:snapshot',
          },
        },
        response: {
          format: JEV_AUDIT_FORMAT,
          version: JEV_AUDIT_VERSION,
          assessmentId,
          timestamp: startedAt,
          responseCode: 200,
          rawResponse: {
            intent: 'feature',
            requirementMatch: 'match',
            sensitiveArea: false,
            irreversible: false,
            riskScore: 0.3,
            confidence,
            requiresReview: false,
            model: 'jev-latest',
          },
        },
        interpretation: {
          format: JEV_AUDIT_FORMAT,
          version: JEV_AUDIT_VERSION,
          assessmentId,
          timestamp: startedAt,
          thresholds: {
            minConfidence: 0.8,
            maxRisk: 0.5,
            sensitiveArea: 1.0,
            irreversible: 1.0,
            nearThresholdMargin: 0.1,
          },
          checks: [
            {
              name: 'test',
              expected: true,
              actual: approved,
              passed: approved,
              weight: 'critical',
            },
          ],
          verdict: {
            status,
            primaryReason: 'test',
          },
          finalScores: {
            confidence,
            risk: 0.3,
            adjustedForRetry: false,
          },
        },
      };
    }

    it('appends and retrieves an audit record', async (t) => {
      const { journal } = makeJournal(t);
      const record = makeAuditRecord();

      await journal.append(record);

      const retrieved = await journal.get(record.assessmentId);
      assert(retrieved);
      assert.equal(retrieved.assessmentId, record.assessmentId);
      assert.equal(retrieved.sessionId, 'sess-1');
    });

    it('searches by criteria', async (t) => {
      const { tempDir, journal } = makeJournal(t);
      const now = Date.now();

      // Add multiple records
      for (let i = 0; i < 5; i++) {
        await journal.append(
          makeAuditRecord({
            sessionId: i < 3 ? 'sess-1' : 'sess-2',
            startedAt: now + i * 1000,
            approved: i < 3,
          }),
        );
      }

      // Search by session
      const sess1 = await journal.search({ sessionId: 'sess-1' });
      assert.equal(sess1.length, 3);

      // Search by status
      const approved = await journal.search({ status: 'approved' });
      assert.equal(approved.length, 3);

      const denied = await journal.search({ status: 'denied' });
      assert.equal(denied.length, 2);

      // Repeated appends must leave exactly one parseable index document whose
      // counters match the journal. JSON.parse throws if appendFileSync left
      // multiple concatenated index documents behind.
      const indexContent = readFileSync(join(tempDir, 'jev-index.json'), 'utf8');
      const index = JSON.parse(indexContent) as {
        stats: { total: number; byStatus: Record<string, number> };
        recent: unknown[];
      };
      assert.equal(index.stats.total, 5);
      assert.equal(index.stats.byStatus.approved, 3);
      assert.equal(index.stats.byStatus.denied, 2);
      assert.equal(index.recent.length, 5);
    });

    it('verifies audit log integrity', async (t) => {
      const { tempDir, journal } = makeJournal(t);
      await journal.append(makeAuditRecord());

      // Verify integrity
      assert.equal(journal.verifyIntegrity(), true, 'audit log should be intact');

      const journalPath = join(tempDir, 'jev-audit.jsonl');

      // One malformed line stays within the documented ceil(1%) tolerance.
      appendFileSync(journalPath, 'corrupted garbage\n');
      assert.equal(
        journal.verifyIntegrity(),
        true,
        'a single malformed line should stay within tolerance',
      );

      // A second malformed line deterministically exceeds the tolerance.
      appendFileSync(journalPath, 'second corrupted line\n');
      assert.equal(
        journal.verifyIntegrity(),
        false,
        'damage beyond the 1% tolerance must be detected',
      );
    });

    it('does not mutate a symlink target through the index path', async (t) => {
      if (process.platform === 'win32') {
        t.skip('O_NOFOLLOW symlink refusal is only reliable on POSIX');
        return;
      }

      const { tempDir, journal } = makeJournal(t);
      const victimPath = join(tempDir, 'victim.txt');
      const sentinel = 'do not touch\n';
      writeFileSync(victimPath, sentinel);
      symlinkSync(victimPath, join(tempDir, 'jev-index.json'));

      // The journal append itself succeeds; only the index update refuses the
      // symlinked state, so the record stays queryable while the target is
      // untouched.
      await journal.append(makeAuditRecord());

      assert.equal(
        readFileSync(victimPath, 'utf8'),
        sentinel,
        'index writes must not follow a symlink to its target',
      );
      assert.equal((await journal.search({})).length, 1);
    });
  });
});
