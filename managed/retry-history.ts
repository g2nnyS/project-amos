import { MAX_PRIOR_FAILURES, MAX_RETRY_ELAPSED_MS, type RetryContext, type RetryFailureCode } from '../review/projection.ts';
import type { HarnessAction } from './harness.ts';

export function journalFailureCode(code: unknown): RetryFailureCode | 'tool_error' {
  switch (code) {
    case 'tool_error': // Fixed Pi tool_result label; the adapter does not inspect error text.
    case 'timeout':
    case 'network_error':
    case 'denied':
    case 'not_found':
      return code;
    default:
      return 'other';
  }
}

export function retryKey(action: HarnessAction, version: number, digest: string): string | null {
  // Opaque shell/tool inputs and normalization failures have no target identity.
  if (action.target === 'unknown' || action.operation === 'unknown' || action.tool === 'unknown') {
    return null;
  }
  return JSON.stringify([action.tool, action.operation, action.target, version, digest]);
}

interface Sequence {
  count: number;
  code: RetryFailureCode;
  firstStart: number;
}

function retain<T>(map: Map<string, T>, key: string, value: T, limit: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value!);
}

/** Only durably authorized confirms are registered; looking up review context is read-only. */
export function createRetryHistory(maxSequences = 512, maxPending = 1024) {
  const sequences = new Map<string, Sequence>();
  const pending = new Map<string, { key: string; sequence: Sequence; startedAt: number }>();
  return {
    context(key: string | null, at: number): RetryContext | undefined {
      const sequence = key === null ? undefined : sequences.get(key);
      if (!sequence?.count) return undefined;
      return {
        priorFailures: sequence.count,
        lastFailureCode: sequence.code,
        elapsedTimeMs: Math.max(0, Math.min(MAX_RETRY_ELAPSED_MS, Math.trunc(at - sequence.firstStart))),
      };
    },
    authorized(callId: string, key: string | null, startedAt: number): void {
      if (key === null) return;
      const sequence = sequences.get(key) ?? { count: 0, code: 'other', firstStart: Infinity };
      retain(sequences, key, sequence, maxSequences);
      retain(pending, callId, { key, sequence, startedAt }, maxPending);
    },
    recordResult(callId: string, status: 'executed' | 'failed' | 'cancelled', code?: string): void {
      const attempt = pending.get(callId);
      if (!attempt) return;
      pending.delete(callId);
      const { key, sequence, startedAt } = attempt;
      // Eviction or a completed/cancelled sibling invalidates outstanding results.
      if (sequences.get(key) !== sequence) return;
      if (status !== 'failed') {
        sequences.delete(key);
        return;
      }
      const label = journalFailureCode(code);
      sequence.code = label === 'tool_error' ? 'other' : label;
      sequence.count = Math.min(MAX_PRIOR_FAILURES, sequence.count + 1);
      sequence.firstStart = Math.min(sequence.firstStart, startedAt);
    },
    close(): void {
      sequences.clear();
      pending.clear();
    },
  };
}
