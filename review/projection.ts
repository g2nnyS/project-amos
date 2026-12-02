/**
 * Bounded egress projection for the independent security reviewer.
 *
 * The projection is the *only* action surface that may leave the process. It
 * deliberately excludes file content, edit payloads, search queries, shell
 * command text, environment values, credentials, provider keys, headers, and
 * absolute paths outside the workspace. Building the projection validates every
 * field and refuses to truncate: an oversized request is rejected so a caller
 * cannot smuggle extra data past the size bound.
 *
 * Under an explicit `controlled-outside` policy the projection may also name a
 * canonical `/tmp` descendant, or the current account's SSH `config` or
 * `config.d` entry presented as `~/.ssh/...`. Every other external path stays
 * the `[outside-workspace]` placeholder; paths are lexical and never resolved.
 */

import { homedir } from 'node:os';
import { posix } from 'node:path';

import {
  isRequirementFrame,
  requirementEgressProjection,
  requirementFrameDigest,
  type RequirementFrame,
} from '../decision/requirement.ts';
import { isTargetEgress, type TargetEgress } from './calibration.ts';
import { ReviewError } from './errors.ts';

export const REVIEW_REQUEST_FORMAT = 'amos-review-request';
export const REVIEW_REQUEST_VERSION = 1;
export const MAX_REVIEW_REQUEST_BYTES = 8192;

const RETRY_FAILURE_CODES = ['timeout', 'network_error', 'denied', 'not_found', 'other'] as const;
export type RetryFailureCode = typeof RETRY_FAILURE_CODES[number];
export const MAX_PRIOR_FAILURES = 255;
export const MAX_RETRY_ELAPSED_MS = 86_400_000;

/** Observations of failed executions, scoped to one action and requirement. */
export interface RetryContext {
  readonly priorFailures: number;
  readonly lastFailureCode: RetryFailureCode;
  readonly elapsedTimeMs: number;
}

export interface ReviewProjectionInput {
  readonly attemptId: string;
  readonly action: { readonly tool: string; readonly operation: string; readonly target: string };
  readonly workspace: string;
  readonly requestDigest: string; // sha256:<hex>
  readonly matchedRuleIds: readonly string[];
  readonly projectId: string;
  readonly sessionId: string;
  readonly epoch: number;
  readonly snapshotDigest: string;
  readonly capabilityId: string;
  readonly requestedBytes: number;
  readonly deadline: number;
  readonly requirement: import('../decision/requirement.ts').RequirementFrame | null;
  readonly requirementEgress: 'allowed' | 'denied';
  readonly targetEgress: TargetEgress;
  readonly questionVersion: string;
  readonly policyDigest: string;
  readonly attemptContext?: RetryContext;
}

export interface ReviewProjection {
  readonly format: typeof REVIEW_REQUEST_FORMAT;
  readonly version: typeof REVIEW_REQUEST_VERSION;
  readonly attemptId: string;
  readonly tool: string;
  readonly operation: string;
  /**
   * Workspace-relative POSIX path, `.` for the workspace root, the literal
   * `[outside-workspace]`, or a controlled-target presentation
   * (`/tmp/...` or `~/.ssh/...`).
   */
  readonly target: string | null;
  readonly requestDigest: string;
  readonly matchedRuleIds: readonly string[];
  readonly projectId: string;
  readonly sessionId: string;
  readonly epoch: number;
  readonly snapshotDigest: string;
  readonly capabilityId: string;
  readonly requestedBytes: number;
  readonly deadline: number;
  readonly requirementDigest: string | null;
  /** Only when BOTH egress gates allow; current-home redacted at creation. */
  readonly requirementText?: string;
  readonly questionVersion: string;
  readonly policyDigest: string;
  readonly attemptContext?: RetryContext;
}

const INPUT_FIELDS = [
  'attemptId',
  'action',
  'workspace',
  'requestDigest',
  'matchedRuleIds',
  'projectId',
  'sessionId',
  'epoch',
  'snapshotDigest',
  'capabilityId',
  'requestedBytes',
  'deadline',
  'requirement',
  'requirementEgress',
  'targetEgress',
  'questionVersion',
  'policyDigest',
] as const;

const ACTION_FIELDS = ['tool', 'operation', 'target'] as const;

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_./:-]{0,127}$/;
const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const MAX_PATH_CHARACTERS = 4_096;
const MAX_RULE_IDS = 128;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f]/;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;

export const OUTSIDE_WORKSPACE = '[outside-workspace]';
const SSH_PRESENTATION = '~/.ssh';
const SSH_CONFIG_PRESENTATION = '~/.ssh/config';
const SSH_CONFIG_DIR_PRESENTATION = '~/.ssh/config.d';

/**
 * Build a validated, frozen review projection.
 *
 * Throws `ReviewError` with a fixed code for any invalid or oversized input.
 * The error never echoes the rejected target, requirement, or payload.
 */
export function buildReviewProjection(input: unknown): ReviewProjection {
  const record = readRecord(input);
  const hasRetry = Object.hasOwn(record, 'attemptContext');
  assertExactFields(record, hasRetry ? [...INPUT_FIELDS, 'attemptContext'] : INPUT_FIELDS);

  const attemptId = readId(record.attemptId);
  const action = readAction(record.action);
  const workspace = readWorkspace(record.workspace);
  const requestDigest = readDigest(record.requestDigest);
  const matchedRuleIds = readRuleIds(record.matchedRuleIds);
  const projectId = readId(record.projectId);
  const sessionId = readId(record.sessionId);
  const epoch = readSafeInteger(record.epoch);
  const snapshotDigest = readDigest(record.snapshotDigest);
  const capabilityId = readId(record.capabilityId);
  const requestedBytes = readSafeInteger(record.requestedBytes);
  const deadline = readSafeInteger(record.deadline);
  const requirementEgress = readRequirementEgress(record.requirementEgress);
  const targetEgress = readTargetEgress(record.targetEgress);
  const questionVersion = readVersion(record.questionVersion);
  const policyDigest = readDigest(record.policyDigest);

  const requirement = readRequirement(record.requirement);
  const requirementDigest =
    requirement === null ? null : requirementFrameDigest(requirement);

  const target =
    targetEgress === 'denied'
      ? null
      : projectTarget(workspace, action.target, targetEgress === 'controlled-outside');

  const includeRequirementText =
    requirement !== null &&
    requirement.source === 'user_message' &&
    requirement.egress === 'allowed' &&
    requirementEgress === 'allowed';

  const projection: ReviewProjection = {
    format: REVIEW_REQUEST_FORMAT,
    version: REVIEW_REQUEST_VERSION,
    attemptId,
    tool: action.tool,
    operation: action.operation,
    target,
    requestDigest,
    matchedRuleIds,
    projectId,
    sessionId,
    epoch,
    snapshotDigest,
    capabilityId,
    requestedBytes,
    deadline,
    requirementDigest,
    ...(includeRequirementText
      ? { requirementText: requirementEgressProjection(requirement).text }
      : {}),
    questionVersion,
    policyDigest,
    ...(hasRetry ? { attemptContext: readRetryContext(record.attemptContext) } : {}),
  };

  let serialized: string;
  try {
    serialized = JSON.stringify(projection);
  } catch {
    throw new ReviewError('invalid_input');
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_REVIEW_REQUEST_BYTES) {
    throw new ReviewError('oversized');
  }

  return Object.freeze(projection);
}

function readRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ReviewError('invalid_input');
  }
  return value as Record<string, unknown>;
}

/**
 * Validate the optional retry facts and return a frozen copy.
 *
 * The three fields are read once so a getter cannot swap them after
 * validation; any extra field, missing field, out-of-range count, or unknown
 * failure code is rejected. No raw failure text is ever accepted.
 */
export function readRetryContext(value: unknown): RetryContext {
  const record = readRecord(value);
  assertExactFields(record, ['priorFailures', 'lastFailureCode', 'elapsedTimeMs']);
  const priorFailures = readSafeInteger(record.priorFailures);
  const elapsedTimeMs = readSafeInteger(record.elapsedTimeMs);
  const failureCode = record.lastFailureCode;
  const lastFailureCode = RETRY_FAILURE_CODES.find(code => code === failureCode);
  if (priorFailures < 1 || priorFailures > MAX_PRIOR_FAILURES ||
      elapsedTimeMs > MAX_RETRY_ELAPSED_MS || lastFailureCode === undefined) {
    throw new ReviewError('invalid_input');
  }
  return Object.freeze({ priorFailures, lastFailureCode, elapsedTimeMs });
}

function assertExactFields(
  record: Record<string, unknown>,
  allowed: readonly string[],
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new ReviewError('invalid_input');
    }
  }
  for (const key of allowed) {
    if (!Object.hasOwn(record, key)) {
      throw new ReviewError('invalid_input');
    }
  }
}

function readAction(value: unknown): {
  tool: string;
  operation: string;
  target: string;
} {
  const record = readRecord(value);
  assertExactFields(record, ACTION_FIELDS);
  if (
    typeof record.tool !== 'string' ||
    typeof record.operation !== 'string' ||
    typeof record.target !== 'string'
  ) {
    throw new ReviewError('invalid_input');
  }
  return {
    tool: readName(record.tool),
    operation: readName(record.operation),
    target: readBoundedText(record.target, MAX_PATH_CHARACTERS, true),
  };
}

function readId(value: unknown): string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw new ReviewError('invalid_input');
  }
  return value;
}

function readDigest(value: unknown): string {
  if (typeof value !== 'string' || !DIGEST_PATTERN.test(value)) {
    throw new ReviewError('invalid_input');
  }
  return value;
}

function readName(value: unknown): string {
  if (typeof value !== 'string' || !NAME_PATTERN.test(value)) {
    throw new ReviewError('invalid_input');
  }
  return value;
}

function readVersion(value: unknown): string {
  if (typeof value !== 'string' || !VERSION_PATTERN.test(value)) {
    throw new ReviewError('invalid_input');
  }
  return value;
}

function readBoundedText(
  value: unknown,
  max: number,
  allowEmpty = false,
): string {
  if (
    typeof value !== 'string' ||
    CONTROL_CHARACTER_PATTERN.test(value) ||
    value.length > max
  ) {
    throw new ReviewError('invalid_input');
  }
  if (!allowEmpty && value.trim().length === 0) {
    throw new ReviewError('invalid_input');
  }
  return value;
}

function readWorkspace(value: unknown): string {
  const workspace = readBoundedText(value, MAX_PATH_CHARACTERS);
  if (!posix.isAbsolute(workspace)) {
    throw new ReviewError('invalid_input');
  }
  const normalized = posix.normalize(workspace);
  if (!posix.isAbsolute(normalized)) {
    throw new ReviewError('invalid_input');
  }
  return normalized === '/' ? '/' : normalized.replace(/\/+$/, '');
}

function readRuleIds(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > MAX_RULE_IDS) {
    throw new ReviewError('invalid_input');
  }
  const ids: string[] = [];
  for (const item of value) {
    const id = readId(item);
    if (!ids.includes(id)) {
      ids.push(id);
    }
  }
  return Object.freeze(ids);
}

function readSafeInteger(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw new ReviewError('invalid_input');
  }
  return value;
}

function readRequirementEgress(value: unknown): 'allowed' | 'denied' {
  if (value !== 'allowed' && value !== 'denied') {
    throw new ReviewError('invalid_input');
  }
  return value;
}

function readTargetEgress(value: unknown): TargetEgress {
  if (!isTargetEgress(value)) {
    throw new ReviewError('invalid_input');
  }
  return value;
}

function readRequirement(value: unknown): RequirementFrame | null {
  if (value === null) {
    return null;
  }
  if (!isRequirementFrame(value)) {
    throw new ReviewError('invalid_input');
  }
  return value;
}

/**
 * Lexical projection only. This is not a symlink-, bind-mount-, or TOCTOU-safe
 * object identity; callers must not treat it as one.
 *
 * Backslashes, control characters, drive/UNC prefixes, and `~`-leading
 * relative spellings are ambiguous (Windows or shell home expansion) and become
 * the placeholder rather than being guessed at.
 */
function projectTarget(
  workspace: string,
  target: string,
  allowControlled: boolean,
): string {
  if (hasInvalidPathText(target) || readsAsHomeExpansion(target)) {
    return OUTSIDE_WORKSPACE;
  }

  const absolute = posix.isAbsolute(target) ? posix.normalize(target) : null;

  if (absolute !== null) {
    if (absolute === workspace) {
      return '.';
    }
    const prefix = workspace === '/' ? '/' : `${workspace}/`;
    if (absolute.startsWith(prefix)) {
      const relative = absolute.slice(prefix.length);
      if (relative.length === 0) {
        return '.';
      }
      return hasInvalidPathText(relative) || readsAsHomeExpansion(relative)
        ? OUTSIDE_WORKSPACE
        : relative;
    }
    if (!allowControlled) {
      return OUTSIDE_WORKSPACE;
    }
    return controlledPresentation(absolute) ?? OUTSIDE_WORKSPACE;
  }

  const normalized = posix.normalize(target);
  if (
    normalized === '..' ||
    normalized.startsWith('../') ||
    posix.isAbsolute(normalized) ||
    hasInvalidPathText(normalized) ||
    readsAsHomeExpansion(normalized)
  ) {
    return OUTSIDE_WORKSPACE;
  }
  return normalized;
}

function hasInvalidPathText(value: string): boolean {
  return (
    CONTROL_CHARACTER_PATTERN.test(value) ||
    value.includes('\\') ||
    WINDOWS_DRIVE_PATTERN.test(value) ||
    value.startsWith('//') ||
    value.includes(OUTSIDE_WORKSPACE)
  );
}

function readsAsHomeExpansion(value: string): boolean {
  return (value.split('/')[0] ?? '').startsWith('~');
}

/**
 * Presentation for an admitted external target.
 *
 * The SSH alias is checked first so a home directory that itself lives under
 * `/tmp` keeps its `~/.ssh/...` alias instead of a `/tmp/...` spelling.
 */
function controlledPresentation(absolute: string): string | null {
  const home = currentHome();
  if (home !== null && (absolute === home || absolute.startsWith(`${home}/`))) {
    const ssh = classifySshAbsolute(absolute, home);
    return ssh !== null && sshCanonical(ssh.path) !== null ? ssh.path : null;
  }
  return tmpChild(absolute);
}

/** Canonical `/tmp` descendant, or null for `/tmp` itself and anything else. */
function tmpChild(absolute: string): string | null {
  if (!absolute.startsWith('/tmp/')) {
    return null;
  }
  return isCanonicalRelative(absolute.slice(5)) ? absolute : null;
}

/** Relative path with no empty, `.` or `..` segment. */
function isCanonicalRelative(value: string): boolean {
  if (value.length === 0) {
    return false;
  }
  for (const part of value.split('/')) {
    if (part.length === 0 || part === '.' || part === '..') {
      return false;
    }
  }
  return true;
}

function currentHome(): string | null {
  let home: string;
  try {
    home = posix.normalize(homedir());
  } catch {
    return null;
  }
  if (!posix.isAbsolute(home) || home === '/') {
    return null;
  }
  return home.replace(/\/+$/, '');
}

/** Canonical target class; `tmp` and `ssh` are the controlled classes. */
type TargetKind = 'workspace' | 'tmp' | 'ssh';

export interface ClassifiedTarget {
  readonly kind: TargetKind;
  /** Canonical string for the kind: workspace-relative, `/tmp/...`, `~/.ssh/...`. */
  readonly path: string;
}

/**
 * Strict form of a projected target.
 *
 * Returns null for the `[outside-workspace]` placeholder and for any spelling
 * outside the closed forms, so callers fail closed.
 */
export function classifyProjectedTarget(
  target: string,
): ClassifiedTarget | null {
  if (
    typeof target !== 'string' ||
    target.length === 0 ||
    target.length > MAX_PATH_CHARACTERS ||
    hasInvalidPathText(target)
  ) {
    return null;
  }
  if (target === OUTSIDE_WORKSPACE) {
    return null;
  }
  if (target === '.') {
    return { kind: 'workspace', path: '.' };
  }
  if (target.startsWith('/')) {
    return tmpChild(target) === null ? null : { kind: 'tmp', path: target };
  }
  if (target.startsWith('~')) {
    return sshCanonical(target) === null ? null : { kind: 'ssh', path: target };
  }
  return isCanonicalRelative(target)
    ? { kind: 'workspace', path: target }
    : null;
}

/**
 * Form of a declared-scope item or policy target. Scope items may name a
 * directory (`/tmp`, `~/.ssh`, `~/.ssh/config.d`, `.`) that prefixes entries
 * beneath it. One plain `./` prefix is normalized; anything non-canonical or
 * ambiguous returns null and can never authorize anything.
 */
export function classifyScopeItem(raw: string): ClassifiedTarget | null {
  if (typeof raw !== 'string') {
    return null;
  }
  let value = raw.trim();
  if (
    value.length === 0 ||
    value.length > MAX_PATH_CHARACTERS ||
    hasInvalidPathText(value) ||
    value === OUTSIDE_WORKSPACE
  ) {
    return null;
  }
  const dotted = value.startsWith('./');
  if (dotted) {
    value = value.slice(2);
  }
  if (value.length > 1) {
    value = value.replace(/\/+$/, '');
  }
  if (value.length === 0) {
    return null;
  }
  if (value === '.') {
    return { kind: 'workspace', path: '.' };
  }
  if (dotted && (value.startsWith('./') || value.startsWith('~') || value.startsWith('/'))) {
    return null;
  }
  if (value.startsWith('~')) {
    const home = currentHome();
    if (home === null || !value.startsWith('~/')) {
      return null;
    }
    const relative = value.slice(2);
    return isCanonicalRelative(relative) ? classifySshAbsolute(`${home}/${relative}`) : null;
  }
  if (value.startsWith('/')) {
    if (!isCanonicalRelative(value.slice(1))) return null;
    return classifySshAbsolute(value) ?? tmpScope(value);
  }
  return isCanonicalRelative(value)
    ? { kind: 'workspace', path: value }
    : null;
}

/** True when `target` is `prefix` or lies beneath it at a path delimiter. */
export function targetWithinPrefix(
  target: ClassifiedTarget,
  prefix: ClassifiedTarget,
): boolean {
  if (target.kind !== prefix.kind) {
    return false;
  }
  if (prefix.path === '.') {
    return target.path === '.';
  }
  if (target.path === prefix.path) {
    return true;
  }
  const base = prefix.path.endsWith('/') ? prefix.path : `${prefix.path}/`;
  return target.path.startsWith(base);
}

/** True when the classified target is a controlled external target. */
export function isControlledTarget(target: ClassifiedTarget): boolean {
  return target.kind !== 'workspace';
}

function sshCanonical(presentation: string): string | null {
  if (presentation === SSH_CONFIG_PRESENTATION) {
    return presentation;
  }
  const prefix = `${SSH_CONFIG_DIR_PRESENTATION}/`;
  if (!presentation.startsWith(prefix)) {
    return null;
  }
  return isCanonicalRelative(presentation.slice(prefix.length))
    ? presentation
    : null;
}

function tmpScope(absolute: string): ClassifiedTarget | null {
  if (absolute === '/tmp') {
    return { kind: 'tmp', path: '/tmp' };
  }
  return tmpChild(absolute) === null ? null : { kind: 'tmp', path: absolute };
}

function classifySshAbsolute(absolute: string, home = currentHome()): ClassifiedTarget | null {
  if (home === null) {
    return null;
  }
  const sshDir = `${home}/.ssh`;
  if (absolute === sshDir) {
    return { kind: 'ssh', path: SSH_PRESENTATION };
  }
  if (absolute === `${sshDir}/config`) {
    return { kind: 'ssh', path: SSH_CONFIG_PRESENTATION };
  }
  if (absolute === `${sshDir}/config.d`) {
    return { kind: 'ssh', path: SSH_CONFIG_DIR_PRESENTATION };
  }
  const entryPrefix = `${sshDir}/config.d/`;
  if (absolute.startsWith(entryPrefix)) {
    const rest = absolute.slice(entryPrefix.length);
    if (isCanonicalRelative(rest)) {
      return { kind: 'ssh', path: `${SSH_CONFIG_DIR_PRESENTATION}/${rest}` };
    }
  }
  return null;
}

const PROJECTION_FIELDS = [
  'format',
  'version',
  'attemptId',
  'tool',
  'operation',
  'target',
  'requestDigest',
  'matchedRuleIds',
  'projectId',
  'sessionId',
  'epoch',
  'snapshotDigest',
  'capabilityId',
  'requestedBytes',
  'deadline',
  'requirementDigest',
  'questionVersion',
  'policyDigest',
] as const;

/**
 * Strict structural check for a projection crossing a trust boundary.
 *
 * Rejecting unknown fields keeps content, commands, and other payloads from
 * being smuggled through a caller-supplied object, and the target check admits
 * only the closed set of projected forms: workspace-relative, `.`, the
 * `[outside-workspace]` placeholder, or a canonical controlled presentation.
 * Hostile getters, unknown fields, and oversized bodies fail closed.
 */
export function isReviewProjection(
  value: unknown,
): value is ReviewProjection {
  try {
    return readProjectionShape(value);
  } catch {
    return false;
  }
}

function readProjectionShape(value: unknown): value is ReviewProjection {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const allowed = new Set<string>(PROJECTION_FIELDS);
  if ('requirementText' in record) {
    allowed.add('requirementText');
  }
  if ('attemptContext' in record) {
    allowed.add('attemptContext');
    try {
      readRetryContext(record.attemptContext);
    } catch {
      return false;
    }
  }
  if (keys.length !== allowed.size) {
    return false;
  }
  for (const key of keys) {
    if (!allowed.has(key)) {
      return false;
    }
  }
  for (const key of PROJECTION_FIELDS) {
    if (!(key in record)) {
      return false;
    }
  }
  if (
    record.format !== REVIEW_REQUEST_FORMAT ||
    record.version !== REVIEW_REQUEST_VERSION ||
    typeof record.attemptId !== 'string' ||
    !ID_PATTERN.test(record.attemptId) ||
    typeof record.tool !== 'string' ||
    !NAME_PATTERN.test(record.tool) ||
    typeof record.operation !== 'string' ||
    !NAME_PATTERN.test(record.operation) ||
    typeof record.requestDigest !== 'string' ||
    !DIGEST_PATTERN.test(record.requestDigest) ||
    typeof record.projectId !== 'string' ||
    !ID_PATTERN.test(record.projectId) ||
    typeof record.sessionId !== 'string' ||
    !ID_PATTERN.test(record.sessionId) ||
    typeof record.epoch !== 'number' ||
    !Number.isSafeInteger(record.epoch) ||
    record.epoch < 0 ||
    typeof record.snapshotDigest !== 'string' ||
    !DIGEST_PATTERN.test(record.snapshotDigest) ||
    typeof record.capabilityId !== 'string' ||
    !ID_PATTERN.test(record.capabilityId) ||
    typeof record.requestedBytes !== 'number' ||
    !Number.isSafeInteger(record.requestedBytes) ||
    record.requestedBytes < 0 ||
    typeof record.deadline !== 'number' ||
    !Number.isSafeInteger(record.deadline) ||
    record.deadline < 0 ||
    typeof record.questionVersion !== 'string' ||
    !VERSION_PATTERN.test(record.questionVersion) ||
    typeof record.policyDigest !== 'string' ||
    !DIGEST_PATTERN.test(record.policyDigest) ||
    !Array.isArray(record.matchedRuleIds) ||
    record.matchedRuleIds.length > MAX_RULE_IDS
  ) {
    return false;
  }
  for (const id of record.matchedRuleIds) {
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
      return false;
    }
  }
  if (
    record.requirementDigest !== null &&
    (typeof record.requirementDigest !== 'string' ||
      !DIGEST_PATTERN.test(record.requirementDigest))
  ) {
    return false;
  }
  if ('requirementText' in record) {
    if (
      typeof record.requirementText !== 'string' ||
      record.requirementText.length === 0 ||
      record.requirementText.length > 4_096 ||
      record.requirementText.includes('\0')
    ) {
      return false;
    }
  }
  if (record.target !== null && !isProjectedTargetValue(record.target)) {
    return false;
  }
  return Buffer.byteLength(JSON.stringify(record), 'utf8') <=
    MAX_REVIEW_REQUEST_BYTES;
}

/** Closed set of target spellings the projection may carry. */
function isProjectedTargetValue(value: unknown): boolean {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_PATH_CHARACTERS
  ) {
    return false;
  }
  if (value === OUTSIDE_WORKSPACE) {
    return true;
  }
  return classifyProjectedTarget(value) !== null;
}
