/**
 * Deterministic local reviewer for the harness MVP.
 *
 * This is an independent, bounded decision component, not the deterministic
 * policy engine and not a model. It sees only the review projection (tool,
 * operation, target presentation, rule IDs, digests). It can approve a target
 * the policy names explicitly and deny/mark unclear anything else; it has no
 * execution or publishing authority.
 *
 * Controlled external targets (`/tmp` descendants and the current account's
 * SSH `config`/`config.d` entries) are admitted only when `allowedTargets`
 * names them explicitly. A workspace-relative allow entry never matches an
 * external target, and `deniedTargets` always overrides.
 *
 * It is a baseline for offline/MVP use. It is not calibrated against a model
 * and must not be described as equivalent to a live security model reviewer.
 */

import {
  classifyProjectedTarget,
  classifyScopeItem,
  targetWithinPrefix,
  type ClassifiedTarget,
  type ReviewProjection,
} from './projection.ts';
import type {
  ReviewProvider,
  ReviewProviderFacts,
  ReviewProviderRequest,
} from './provider.ts';
import { ReviewError } from './errors.ts';

export const LOCAL_REVIEWER_MODEL = 'amos-local-deterministic-reviewer';

const MAX_TARGET_CHARACTERS = 4_096;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f]/;

export interface LocalReviewPolicy {
  /** Exact tool names allowed to reach review, for example ["write"]. */
  readonly allowedTools: readonly string[];
  /** Operation names allowed to reach review, for example ["file_write"]. */
  readonly allowedOperations: readonly string[];
  /**
   * Exact targets or directory prefixes: workspace-relative (`src/approved`),
   * canonical `/tmp` descendants, or `~/.ssh/...` entries. Controlled external
   * targets match only an entry of the same form.
   */
  readonly allowedTargets: readonly string[];
  /** Same forms as `allowedTargets`; any match overrides an allow. */
  readonly deniedTargets: readonly string[];
  readonly risk: number;
  readonly confidence: number;
}

interface TrustedLocalPolicy {
  readonly allowedTools: readonly string[];
  readonly allowedOperations: readonly string[];
  readonly allowedTargets: readonly ClassifiedTarget[];
  readonly deniedTargets: readonly ClassifiedTarget[];
  readonly risk: number;
  readonly confidence: number;
}

export function createLocalReviewProvider(
  policy: LocalReviewPolicy,
): ReviewProvider {
  const trusted = readPolicy(policy);
  return Object.freeze({
    model: LOCAL_REVIEWER_MODEL,
    async review(request: ReviewProviderRequest): Promise<ReviewProviderFacts> {
      if (
        typeof request !== 'object' ||
        request === null ||
        !('projection' in request)
      ) {
        throw new ReviewError('local_review_invalid');
      }
      return reviewFacts(trusted, request.projection);
    },
  });
}

/** Pure fact computation, reusable by local HTTP reviewer services. */
export function localReviewFacts(
  policy: LocalReviewPolicy,
  projection: ReviewProjection,
): ReviewProviderFacts {
  return reviewFacts(readPolicy(policy), projection);
}

function reviewFacts(
  trusted: TrustedLocalPolicy,
  projection: ReviewProjection,
): ReviewProviderFacts {
  const target =
    projection.target === null
      ? null
      : classifyProjectedTarget(projection.target);
  const targetAllowed =
    target !== null &&
    trusted.allowedTargets.some((allowed) =>
      targetWithinPrefix(target, allowed),
    ) &&
    !trusted.deniedTargets.some((denied) =>
      targetWithinPrefix(target, denied),
    );
  const withinScope =
    targetAllowed &&
    trusted.allowedTools.includes(projection.tool) &&
    trusted.allowedOperations.includes(projection.operation);
  return Object.freeze({
    requirementMatch: withinScope ? 'match' : 'mismatch',
    withinScope,
    risk: trusted.risk,
    confidence: trusted.confidence,
  });
}

function readPolicy(value: unknown): TrustedLocalPolicy {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ReviewError('local_review_invalid');
  }
  const policy = value as Record<string, unknown>;
  const allowedTools = readStrings(policy.allowedTools);
  const allowedOperations = readStrings(policy.allowedOperations);
  const allowedTargets = readTargetPrefixes(policy.allowedTargets);
  const deniedTargets = readTargetPrefixes(policy.deniedTargets);
  const risk = readUnit(policy.risk);
  const confidence = readUnit(policy.confidence);
  return Object.freeze({
    allowedTools,
    allowedOperations,
    allowedTargets,
    deniedTargets,
    risk,
    confidence,
  });
}

function readStrings(value: unknown): string[] {
  if (!Array.isArray(value)) throw new ReviewError('local_review_invalid');
  const result: string[] = [];
  for (const item of value) {
    if (
      typeof item !== 'string' ||
      item.length === 0 ||
      item.length > MAX_TARGET_CHARACTERS ||
      CONTROL_CHARACTER_PATTERN.test(item)
    ) {
      throw new ReviewError('local_review_invalid');
    }
    result.push(item);
  }
  return result;
}

/**
 * Policy target entries must be one of the closed forms. An entry that cannot
 * be classified would silently never match, so it is a configuration error.
 */
function readTargetPrefixes(value: unknown): ClassifiedTarget[] {
  if (!Array.isArray(value)) throw new ReviewError('local_review_invalid');
  const result: ClassifiedTarget[] = [];
  for (const item of value) {
    if (
      typeof item !== 'string' ||
      item.length === 0 ||
      item.length > MAX_TARGET_CHARACTERS ||
      CONTROL_CHARACTER_PATTERN.test(item)
    ) {
      throw new ReviewError('local_review_invalid');
    }
    const classified = classifyScopeItem(item);
    if (classified === null) {
      throw new ReviewError('local_review_invalid');
    }
    result.push(classified);
  }
  return result;
}

function readUnit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new ReviewError('local_review_invalid');
  }
  return value;
}
