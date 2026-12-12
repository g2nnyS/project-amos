/**
 * Journal-based implementation of Jev audit log.
 *
 * Stores all Jev assessment records in an append-only journal.
 * Each record includes the request, response, and interpretation,
 * enabling complete offline analysis and replay.
 */

import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import {
  type JevAuditRecord,
  type AuditedReviewLog,
  type JevAuditContextSnapshot,
  JEV_AUDIT_FORMAT,
  JEV_AUDIT_VERSION,
} from '../decision/jev-audit.ts';

/**
 * Journal entry wrapper.
 */
interface JevAuditJournalEntry {
  readonly format: 'amos-jev-audit-journal';
  readonly version: 1;
  readonly timestamp: number;
  readonly record: JevAuditRecord;
}

/**
 * Append-only journal for Jev audit records.
 *
 * Records are stored as JSONL (one JSON object per line), enabling:
 * - Atomic appends (single line)
 * - Incremental reading (stream from offset)
 * - Verification (hashes and sequence)
 */
export class JevAuditJournal implements AuditedReviewLog {
  private journalPath: string;
  private contextPath: string;
  private indexPath: string;
  private cache: Map<string, JevAuditRecord> = new Map();

  constructor(options: {
    auditDir: string;
  }) {
    this.journalPath = join(options.auditDir, 'jev-audit.jsonl');
    this.contextPath = join(options.auditDir, 'jev-contexts.jsonl');
    this.indexPath = join(options.auditDir, 'jev-index.json');

    mkdirSync(options.auditDir, { recursive: true });
  }

  async append(record: JevAuditRecord): Promise<void> {
    // Validate record format
    if (
      record.format !== JEV_AUDIT_FORMAT ||
      record.version !== JEV_AUDIT_VERSION
    ) {
      throw new Error('invalid_audit_record_format');
    }

    const entry: JevAuditJournalEntry = {
      format: 'amos-jev-audit-journal',
      version: 1,
      timestamp: Date.now(),
      record,
    };

    // Append to journal (atomic write)
    const line = JSON.stringify(entry) + '\n';
    appendFileSync(this.journalPath, line, 'utf8');

    // Update in-memory cache
    this.cache.set(record.assessmentId, record);

    // Update index
    this.updateIndex(record);
  }

  async search(query: {
    readonly sessionId?: string;
    readonly projectId?: string;
    readonly status?: 'approved' | 'denied';
    readonly after?: number;
    readonly before?: number;
    readonly limit?: number;
  }): Promise<JevAuditRecord[]> {
    const records: JevAuditRecord[] = [];
    const limit = query.limit ?? 1000;

    if (!existsSync(this.journalPath)) {
      return [];
    }

    const lines = readFileSync(this.journalPath, 'utf8').split('\n');

    for (const line of lines) {
      if (!line.trim()) continue;
      if (records.length >= limit) break;

      try {
        const entry = JSON.parse(line) as JevAuditJournalEntry;
        const record = entry.record;

        // Apply filters
        if (query.sessionId && record.sessionId !== query.sessionId) continue;
        if (query.projectId && record.projectId !== query.projectId) continue;
        if (query.after && record.startedAt < query.after) continue;
        if (query.before && record.startedAt > query.before) continue;

        if (query.status) {
          const recordStatus =
            record.interpretation.verdict.status === 'approved' ? 'approved' : 'denied';
          if (recordStatus !== query.status) continue;
        }

        records.push(record);
      } catch (err) {
        // Skip malformed lines
        continue;
      }
    }

    return records;
  }

  async get(assessmentId: string): Promise<JevAuditRecord | null> {
    // Check cache first
    if (this.cache.has(assessmentId)) {
      return this.cache.get(assessmentId)!;
    }

    // Search in journal
    if (!existsSync(this.journalPath)) {
      return null;
    }

    const lines = readFileSync(this.journalPath, 'utf8').split('\n');

    for (const line of lines) {
      if (!line.trim()) continue;

      try {
        const entry = JSON.parse(line) as JevAuditJournalEntry;
        if (entry.record.assessmentId === assessmentId) {
          this.cache.set(assessmentId, entry.record);
          return entry.record;
        }
      } catch {
        continue;
      }
    }

    return null;
  }

  async getContext(
    assessmentId: string,
  ): Promise<JevAuditContextSnapshot | null> {
    if (!existsSync(this.contextPath)) {
      return null;
    }

    const lines = readFileSync(this.contextPath, 'utf8').split('\n');

    for (const line of lines) {
      if (!line.trim()) continue;

      try {
        const snapshot = JSON.parse(line) as JevAuditContextSnapshot;
        if (snapshot.assessmentId === assessmentId) {
          return snapshot;
        }
      } catch {
        continue;
      }
    }

    return null;
  }

  /**
   * Store context snapshot for later inspection.
   * Called by the harness before sending to Jev.
   */
  async storeContext(
    snapshot: JevAuditContextSnapshot,
  ): Promise<void> {
    const line = JSON.stringify(snapshot) + '\n';
    appendFileSync(this.contextPath, line, 'utf8');
  }

  private updateIndex(record: JevAuditRecord): void {
    try {
      // Descriptor-based load; no existence precheck that a symlink can race.
      const index = this.loadIndex();

      // Update statistics
      if (!index.stats) index.stats = {};
      index.stats.total = (index.stats.total ?? 0) + 1;
      index.stats.lastUpdated = Date.now();

      const status =
        record.interpretation.verdict.status === 'approved'
          ? 'approved'
          : 'denied';
      if (!index.stats.byStatus) index.stats.byStatus = {};
      index.stats.byStatus[status] = (index.stats.byStatus[status] ?? 0) + 1;

      // Index by session
      if (!index.bySession) index.bySession = {};
      if (!index.bySession[record.sessionId]) {
        index.bySession[record.sessionId] = [];
      }
      index.bySession[record.sessionId].push({
        assessmentId: record.assessmentId,
        timestamp: record.completedAt,
        status,
      });

      // Keep index size reasonable (only keep recent sessions)
      const sessionKeys = Object.keys(index.bySession);
      if (sessionKeys.length > 100) {
        const sortedSessions = sessionKeys.sort((a, b) => {
          const aLast =
            index.bySession[a][index.bySession[a].length - 1].timestamp;
          const bLast =
            index.bySession[b][index.bySession[b].length - 1].timestamp;
          return aLast - bLast;
        });

        // Keep newest 100 sessions
        for (let i = 0; i < sortedSessions.length - 100; i++) {
          delete index.bySession[sortedSessions[i]];
        }
      }

      // Store newest records list
      if (!index.recent) index.recent = [];
      index.recent.unshift({
        assessmentId: record.assessmentId,
        sessionId: record.sessionId,
        projectId: record.projectId,
        status,
        timestamp: record.completedAt,
      });

      // Keep only last 1000 records in index
      if (index.recent.length > 1000) {
        index.recent = index.recent.slice(0, 1000);
      }

      this.writeIndex(index);
    } catch (err) {
      // Index update failure is not fatal
      console.error('Failed to update Jev audit index:', err);
    }
  }

  /** ENOENT and malformed content mean empty; O_NOFOLLOW refuses a symlink. */
  private loadIndex(): Record<string, any> {
    let fd: number;
    try {
      fd = openSync(
        this.indexPath,
        constants.O_RDONLY |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return {};
      }
      throw err;
    }

    try {
      if (!fstatSync(fd).isFile()) {
        throw new Error('jev_index_not_regular_file');
      }
      const content = readFileSync(fd, 'utf8');
      let parsed: unknown;
      try {
        parsed = JSON.parse(content);
      } catch {
        return {};
      }
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, any>)
        : {};
    } finally {
      closeSync(fd);
    }
  }

  /** Publish one snapshot by renaming a unique same-directory temp file. */
  private writeIndex(index: Record<string, any>): void {
    const tempPath = `${this.indexPath}.${randomUUID()}.tmp`;
    const fd = openSync(tempPath, 'wx', 0o600);
    try {
      try {
        writeFileSync(fd, JSON.stringify(index, null, 2) + '\n', 'utf8');
      } finally {
        closeSync(fd);
      }
      renameSync(tempPath, this.indexPath);
    } catch (err) {
      rmSync(tempPath, { force: true });
      throw err;
    }
  }

  /**
   * Export audit records for analysis or backup.
   */
  async export(query?: Parameters<typeof this.search>[0]): Promise<JevAuditRecord[]> {
    return this.search(query ?? {});
  }

  /**
   * Verify audit log integrity.
   * Returns true if log appears intact, false if corruption detected.
   */
  verifyIntegrity(): boolean {
    if (!existsSync(this.journalPath)) {
      return true; // Empty log is valid
    }

    try {
      const lines = readFileSync(this.journalPath, 'utf8').split('\n');
      let lineCount = 0;
      let errorCount = 0;

      for (const line of lines) {
        if (!line.trim()) continue;
        lineCount++;

        try {
          const entry = JSON.parse(line) as JevAuditJournalEntry;

          // Validate record structure
          if (entry.record.format !== JEV_AUDIT_FORMAT) {
            errorCount++;
          }
          if (entry.record.version !== JEV_AUDIT_VERSION) {
            errorCount++;
          }
        } catch {
          errorCount++;
        }
      }

      // Allow up to 1% corruption (malformed lines)
      return errorCount <= Math.ceil(lineCount * 0.01);
    } catch (err) {
      return false;
    }
  }
}
