import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

import type {
  AgentBeforeSettleEventResult,
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
  ToolResultEvent,
  ToolResultEventResult,
  UserBashEvent,
} from '@earendil-works/pi-coding-agent';

import {
  buildJevAssessmentAudit,
  buildUserLiteralGrantAudit,
} from '../../decision/audit.ts';
import {
  combineWithAssessment,
  type CombinedAssessmentResult,
} from '../../decision/combine.ts';
import {
  loadJevConfig,
  type JevConfigLoadOptions,
  type LoadedJevConfig,
} from '../../decision/config.ts';
import {
  applyUserLiteralGrant,
  type UserLiteralGrant,
} from '../../decision/grant.ts';
import type { RequirementFrame } from '../../decision/requirement.ts';
import { createRequirementSessionStore } from '../../decision/session.ts';
import {
  createRequirementRegistry,
  defaultRequirementRegistryPath,
  type RequirementRegistry,
} from '../../decision/requirement-registry.ts';
import type { AssessmentContext } from '../../decision/types.ts';
import {
  createInjectorSession,
  getProjectSeedSnapshot,
  guidancePacksForRuleIds,
  type InjectionBlock,
  type InjectorSession,
} from '../../injector/index.ts';
import {
  createChangeReview,
  type ChangeReviewOptions,
  type ChangeReviewResult,
} from '../../workflow/change-review.ts';
import {
  parseWorkflowGateConfig,
  type WorkflowGateConfig,
} from '../../workflow/config.ts';
import {
  reviewEngineeringChange,
  type EngineeringReviewInput,
  type EngineeringReviewResult,
} from '../../workflow/engineering-review.ts';
import {
  assessShellCommand,
  type AssessShellOptions,
  type ShellAssessment,
  type ShellDialect,
} from '../../workflow/shell.ts';
import { createHash } from 'node:crypto';
import {
  createLogOnlyRecorder,
  type LogOnlyRecorder,
} from '../shared/log-only.ts';
import {
  createEmptyAdvisorySession,
  loadActivationGuidance,
  loadActivationRuntime,
} from '../shared/activation-guidance.ts';
import {
  readHostProjection,
  type HostProjectionLoad,
} from '../shared/host-projection.ts';
import {
  PI_MANAGED_CAPABILITIES,
  writeHarnessRuntimeReport,
} from '../shared/runtime-report.ts';
import type { ActivationRuntime } from '../../activation/runtime.ts';
import {
  createHarnessGate,
  type HarnessGate,
  type HarnessRequirementState,
  type HarnessReviewOptions,
} from '../../managed/harness.ts';
import {
  createJevManagedReviewer,
  isValidPolicy,
  type CalibrationEvidence,
  type ReviewerPolicy,
} from '../../review/index.ts';
import type { ActionNormalization } from '../shared/types.ts';
import {
  normalizePiToolCall,
  normalizePiUserBash,
} from './normalize.ts';

export interface PiAmosConfig {
  mode: 'log-only';
  rulesPath: string;
  schemaPath: string;
  logPath: string;
}

/** Fixed, non-secret codes returned by the opt-in workflow gate. */
export const WORKFLOW_SHELL_DENIED = 'workflow_shell_denied';
export const WORKFLOW_SHELL_CONFIRMATION_REQUIRED =
  'workflow_shell_confirmation_required';
export const WORKFLOW_CONFIG_ERROR = 'workflow_config_error';

/** Namespaced system-prompt section and custom-message type. */
export const WORKFLOW_GUIDANCE_SECTION = 'amos-workflow-guidance';
export const WORKFLOW_REVIEW_CUSTOM_TYPE = 'amos-workflow-review';

/**
 * Fixed code for an explicit `mode: "strict"` request seen by the ordinary
 * extension. Strict hosting requires the separate controlled entrypoint; this
 * extension cannot enforce it, so every tool path fails closed instead of
 * silently degrading to log-only.
 */
export const AMOS_STRICT_REQUIRES_CONTROLLED_HOST =
  'amos_strict_requires_controlled_host';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Read a tool name for the engine_error fallback without trusting getters. */
function fallbackToolName(event: unknown): string {
  try {
    if (isRecord(event)) {
      const tool = event.toolName;
      if (isNonBlankString(tool)) {
        return tool;
      }
    }
  } catch {
    // A throwing getter cannot contribute a tool name.
  }
  return 'unknown';
}

/**
 * Read `.pi/amos.json` relative to the explicit Pi session directory.
 *
 * Returns null for every invalid shape so callers can degrade to a no-op
 * recorder without letting configuration errors reach a tool call.
 */
export function readPiConfig(directory: string): PiAmosConfig | null {
  if (!isNonBlankString(directory) || !isAbsolute(directory)) {
    return null;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(directory, '.pi', 'amos.json'), 'utf8'));
  } catch {
    return null;
  }

  if (!isRecord(raw)) {
    return null;
  }
  if (raw.mode !== 'log-only') {
    return null;
  }

  const { rulesPath, schemaPath, logPath } = raw;
  if (
    !isNonBlankString(rulesPath) ||
    !isNonBlankString(schemaPath) ||
    !isNonBlankString(logPath)
  ) {
    return null;
  }

  return {
    mode: 'log-only',
    rulesPath: resolve(directory, rulesPath),
    schemaPath: resolve(directory, schemaPath),
    logPath: resolve(directory, logPath),
  };
}

interface PiActivationGuidanceConfig {
  readonly snapshotPath: string;
  readonly projectId: string;
  readonly expected?: {
    readonly activationDigest: string;
    readonly epoch: number;
    readonly policyVersion: string;
  };
}

type PiActivationGuidanceState =
  | { readonly status: 'absent' }
  | { readonly status: 'enabled'; readonly config: PiActivationGuidanceConfig }
  | { readonly status: 'error' };

/**
 * Optional `.pi/amos.json` `activation` field. Missing means the legacy seed;
 * present-but-invalid means an empty advisory session (never a seed fallback).
 * The security recorder is independent and is never disabled by this field.
 */
function readPiActivationGuidanceConfig(
  directory: string,
  hostLoad: HostProjectionLoad = readHostProjection(directory),
): PiActivationGuidanceState {
  if (!isNonBlankString(directory) || !isAbsolute(directory)) {
    return { status: 'absent' };
  }
  const projection = hostLoad;
  if (projection.status === 'error') return { status: 'error' };
  if (projection.status === 'ready') {
    return {
      status: 'enabled',
      config: {
        snapshotPath: projection.projection.activation.snapshotPath,
        projectId: projection.projection.activation.projectId,
        expected: {
          activationDigest: projection.projection.activationDigest,
          epoch: projection.projection.epoch,
          policyVersion: projection.projection.policyVersion,
        },
      },
    };
  }
  const configPath = join(directory, '.pi', 'amos.json');
  if (!existsSync(configPath)) {
    return { status: 'absent' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch {
    return { status: 'error' };
  }
  if (!isRecord(raw) || raw.activation === undefined) {
    return { status: 'absent' };
  }
  try {
    if (!isRecord(raw.activation)) return { status: 'error' };
    const keys = Object.keys(raw.activation);
    if (keys.some((key) => key !== 'snapshotPath' && key !== 'projectId')) {
      return { status: 'error' };
    }
    const snapshotPath = raw.activation.snapshotPath;
    const projectId = raw.activation.projectId;
    if (
      !isNonBlankString(snapshotPath) ||
      !isNonBlankString(projectId) ||
      !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(projectId)
    ) {
      return { status: 'error' };
    }
    return {
      status: 'enabled',
      config: { snapshotPath: resolve(directory, snapshotPath), projectId },
    };
  } catch {
    return { status: 'error' };
  }
}

interface PiManagedReviewConfig {
  readonly reviewer: 'jev';
  readonly jevConfigPath: string;
  readonly policy: ReviewerPolicy;
  readonly calibration: CalibrationEvidence | null;
  readonly ceilingDigest: string;
  readonly grantTtlMs?: number;
}

interface PiManagedConfig {
  readonly auditPath: string;
  readonly requirementEgress: 'allowed' | 'denied';
  readonly review: PiManagedReviewConfig | null;
}

type PiManagedState =
  | { readonly status: 'absent' }
  | { readonly status: 'enabled'; readonly config: PiManagedConfig }
  | { readonly status: 'error'; readonly code?: string };

/**
 * Optional `.pi/amos.json` `managed` field. When enabled, the harness pre-call
 * hook becomes enforcing for normalized tool actions. An absent field keeps
 * the existing Stage A log-only behavior; a malformed/enabled-but-invalid
 * field fails closed in the adapter (all tool calls blocked).
 */
function readPiManagedState(
  directory: string,
  hostLoad: HostProjectionLoad = readHostProjection(directory),
): PiManagedState {
  if (!isNonBlankString(directory) || !isAbsolute(directory)) {
    return { status: 'absent' };
  }
  const projection = hostLoad;
  if (projection.status === 'error') {
    return {
      status: 'error',
      ...(projection.code === undefined ? {} : { code: projection.code }),
    };
  }
  if (projection.status === 'ready') {
    const managed = projection.projection.managed;
    if (!managed.enabled) return { status: 'absent' };
    const review = managed.review;
    return {
      status: 'enabled',
      config: {
        auditPath: managed.auditPath,
        requirementEgress: managed.requirementEgress,
        review:
          review === null
            ? null
            : {
                reviewer: review.reviewer,
                jevConfigPath: review.jevConfigPath,
                policy: review.policy,
                calibration: review.calibration,
                ceilingDigest: review.ceilingDigest,
                grantTtlMs: review.grantTtlMs,
              },
      },
    };
  }
  const configPath = join(directory, '.pi', 'amos.json');
  if (!existsSync(configPath)) {
    return { status: 'absent' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch {
    // An unparseable shared config is already handled by the workflow gate and
    // recorder. Without a readable `managed` field there is no explicit
    // managed-mode request to fail closed for.
    return { status: 'absent' };
  }
  if (!isRecord(raw) || raw.managed === undefined) {
    return { status: 'absent' };
  }
  try {
    if (!isRecord(raw.managed)) return { status: 'error' };
    if (raw.managed.enabled !== true) {
      return raw.managed.enabled === false
        ? { status: 'absent' }
        : { status: 'error' };
    }
    const keys = Object.keys(raw.managed);
    if (
      keys.some(
        (key) =>
          key !== 'enabled' &&
          key !== 'auditPath' &&
          key !== 'requirementEgress' &&
          key !== 'review',
      )
    ) {
      return { status: 'error' };
    }
    const auditPath = raw.managed.auditPath;
    if (!isNonBlankString(auditPath)) return { status: 'error' };
    const requirementEgress = raw.managed.requirementEgress ?? 'denied';
    if (requirementEgress !== 'allowed' && requirementEgress !== 'denied') {
      return { status: 'error' };
    }
    const review = readPiManagedReview(raw.managed.review);
    if (review === LEGACY_REVIEWER) {
      return { status: 'error', code: 'reviewer_migration_required' };
    }
    if (review === undefined) return { status: 'error' };
    return {
      status: 'enabled',
      config: {
        auditPath: resolve(directory, auditPath),
        requirementEgress,
        review,
      },
    };
  } catch {
    return { status: 'error' };
  }
}

const LEGACY_REVIEWER = 'reviewer_migration_required' as const;

function readPiManagedReview(
  value: unknown,
): PiManagedReviewConfig | null | undefined | typeof LEGACY_REVIEWER {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value);
  // Legacy HTTP-reviewer fields are an explicit migration stop, never a
  // silent fallback: managed mode stays blocked until a human republishes a
  // Jev reviewer configuration.
  if (
    keys.some(
      (key) =>
        key !== 'reviewer' &&
        key !== 'jevConfigPath' &&
        key !== 'policy' &&
        key !== 'calibration' &&
        key !== 'ceilingDigest' &&
        key !== 'grantTtlMs',
    )
  ) {
    return LEGACY_REVIEWER;
  }
  if (
    value.reviewer !== 'jev' ||
    !isNonBlankString(value.jevConfigPath) ||
    value.jevConfigPath.includes('\0') ||
    !isNonBlankString(value.ceilingDigest) ||
    !/^sha256:[a-f0-9]{64}$/.test(value.ceilingDigest) ||
    !isValidPolicy(value.policy)
  ) {
    return undefined;
  }
  const calibration = value.calibration;
  if (
    calibration !== null &&
    calibration !== undefined &&
    (!isRecord(calibration) ||
      calibration.format !== 'amos-review-calibration' ||
      calibration.version !== 1)
  ) {
    return undefined;
  }
  if (
    value.grantTtlMs !== undefined &&
    (typeof value.grantTtlMs !== 'number' ||
      !Number.isSafeInteger(value.grantTtlMs) ||
      value.grantTtlMs <= 0 ||
      value.grantTtlMs > 60_000)
  ) {
    return undefined;
  }
  return {
    reviewer: 'jev',
    jevConfigPath: value.jevConfigPath,
    policy: value.policy,
    calibration: (calibration ?? null) as CalibrationEvidence | null,
    ceilingDigest: value.ceilingDigest,
    ...(value.grantTtlMs === undefined ? {} : { grantTtlMs: value.grantTtlMs }),
  };
}

/**
 * Detect an explicit `mode: "strict"` request in `.pi/amos.json`.
 *
 * Pi has no reliable way for an ordinary extension to stop the host, so a
 * strict request must never be treated as an inert configuration. Every other
 * shape (missing file, unreadable or malformed JSON, absent or non-strict mode)
 * returns false so existing Stage A behavior is unchanged. Nothing here ever
 * reports the file, path, or raw payload.
 */
export function requestsPiStrictMode(directory: string): boolean {
  if (!isNonBlankString(directory) || !isAbsolute(directory)) {
    return false;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(directory, '.pi', 'amos.json'), 'utf8'));
  } catch {
    return false;
  }

  return isRecord(raw) && raw.mode === 'strict';
}


export interface PiWorkflowGateState {
  readonly status: 'absent' | 'enabled' | 'error';
  readonly config: WorkflowGateConfig | null;
}

/**
 * Read only the optional `workflowGate` field from `.pi/amos.json`.
 *
 * A missing file, missing field, or explicit `enabled: false` is inert. A
 * present but malformed gate is reported as `error` so the caller can fail
 * closed without ever exposing the path, raw configuration, or secret values.
 */
export function readPiWorkflowGateState(
  directory: string,
  hostLoad: HostProjectionLoad = readHostProjection(directory),
): PiWorkflowGateState {
  if (!isNonBlankString(directory) || !isAbsolute(directory)) {
    return { status: 'absent', config: null };
  }

  const projection = hostLoad;
  if (projection.status === 'error') return { status: 'error', config: null };
  if (projection.status === 'ready') {
    const config = projection.projection.workflowGate as WorkflowGateConfig;
    return config.enabled
      ? { status: 'enabled', config }
      : { status: 'absent', config: null };
  }

  const configPath = join(directory, '.pi', 'amos.json');
  if (!existsSync(configPath)) {
    return { status: 'absent', config: null };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch {
    // An existing but unreadable/malformed configuration cannot prove that the
    // gate was disabled, so gated actions must fail closed.
    return { status: 'error', config: null };
  }

  if (
    !isRecord(raw) ||
    !Object.prototype.hasOwnProperty.call(raw, 'workflowGate')
  ) {
    return { status: 'absent', config: null };
  }

  try {
    const config = parseWorkflowGateConfig(raw.workflowGate, directory);
    if (config === null || !config.enabled) {
      return { status: 'absent', config: null };
    }
    return { status: 'enabled', config };
  } catch {
    return { status: 'error', config: null };
  }
}

export interface PiShellSettings {
  readonly shellPath?: string;
  readonly shellCommandPrefix?: string;
}

/**
 * Dependency seam for the opt-in workflow gate. Production uses the real
 * modules; tests can inject bounded fakes so no test invokes npm, Jev, or a
 * model. UI access still comes from Pi's `ctx`, which tests also supply.
 */
export interface PiWorkflowDependencies {
  /**
   * Create one advisory injector session for the explicit session directory.
   * Production uses the legacy seed unless `.pi/amos.json` configures an
   * activation snapshot.
   */
  createSession(directory: string, key?: string): InjectorSession;
  assessShellCommand(
    command: string,
    options: AssessShellOptions,
  ): ShellAssessment;
  createChangeReview(options: ChangeReviewOptions): Promise<ChangeReviewResult>;
  loadJevConfig(
    path: string,
    options?: JevConfigLoadOptions,
  ): LoadedJevConfig;
  reviewEngineeringChange(
    input: EngineeringReviewInput,
  ): Promise<EngineeringReviewResult>;
  getSettings(): PiShellSettings;
}

export type PiWorkflowOverrides = Partial<PiWorkflowDependencies>;

type GateDecision =
  | { readonly action: 'allow' }
  | { readonly action: 'block'; readonly code: string };

const ALLOW: GateDecision = { action: 'allow' };

function block(code: string): GateDecision {
  return { action: 'block', code };
}

function createDefaultDependencies(
  pi: ExtensionAPI,
  projection: (directory: string, key: string) => HostProjectionLoad = readHostProjection,
): PiWorkflowDependencies {
  return {
    createSession(directory: string, key = directory): InjectorSession {
      const activation = readPiActivationGuidanceConfig(directory, projection(directory, key));
      if (activation.status === 'enabled') {
        return loadActivationGuidance({
          snapshotPath: activation.config.snapshotPath,
          projectId: activation.config.projectId,
          workspace: directory,
        }).createSession();
      }
      if (activation.status === 'error') {
        return createEmptyAdvisorySession();
      }
      return createInjectorSession(getProjectSeedSnapshot());
    },
    assessShellCommand,
    createChangeReview,
    loadJevConfig,
    reviewEngineeringChange,
    getSettings() {
      const settings = pi.getSettings();
      return {
        ...(typeof settings.shellPath === 'string'
          ? { shellPath: settings.shellPath }
          : {}),
        ...(typeof settings.shellCommandPrefix === 'string'
          ? { shellCommandPrefix: settings.shellCommandPrefix }
          : {}),
      };
    },
  };
}

const MAX_GUIDANCE_SESSIONS = 32;
const MAX_QUEUED_TOOL_CALLS = 256;
const MAX_MANAGED_REQUIREMENT_BINDINGS = 32;
/** Bound the safe semantic context so compound commands stay reviewable. */
const MAX_ASSESSMENT_CONTEXT_OPERATIONS = 16;

interface GuidanceSessionState {
  readonly injector: InjectorSession;
  readonly committedRuleIds: Set<string>;
}

type ManagedGateState =
  | { readonly status: 'absent' }
  | { readonly status: 'error'; readonly code?: string }
  | {
      readonly status: 'ready';
      readonly gate: HarnessGate;
      readonly runtime: ActivationRuntime;
      readonly loadedAt: string;
    };

/**
 * Pi log-only extension plus an optional engineering workflow gate.
 *
 * The security audit path is unchanged. The workflow gate is enabled only by
 * the separate `workflowGate` field in `.pi/amos.json`; when it is absent or
 * disabled this adapter records and returns exactly as before.
 */
export default function amosPiLogOnly(
  pi: ExtensionAPI,
  overrides?: PiWorkflowOverrides,
): void {
  const dependencies: PiWorkflowDependencies = {
    ...createDefaultDependencies(pi, projectionFor),
    ...(overrides ?? {}),
  };

  const recorders = new Map<string, LogOnlyRecorder>();
  const hostProjections = new Map<string, HostProjectionLoad>();

  function projectionFor(directory: string, key: string): HostProjectionLoad {
    const cacheKey = `${directory.length}:${directory}${key}`;
    const existing = hostProjections.get(cacheKey);
    if (existing !== undefined) return existing;
    const loaded = readHostProjection(directory);
    hostProjections.set(cacheKey, loaded);
    return loaded;
  }

  function managedStateFor(directory: string, key: string): PiManagedState {
    return readPiManagedState(directory, projectionFor(directory, key));
  }

  function requirementContext(
    directory: string,
    key: string,
  ): { readonly projectId: string; readonly epoch: number } | null {
    const contextKey = `${directory.length}:${directory}${key}`;
    const cached = requirementContexts.get(contextKey);
    if (cached !== undefined) {
      return cached;
    }
    let context: { readonly projectId: string; readonly epoch: number } | null =
      null;
    try {
      const activation = readPiActivationGuidanceConfig(directory, projectionFor(directory, key));
      if (activation.status === 'enabled') {
        const loaded = loadActivationRuntime({
          snapshotPath: activation.config.snapshotPath,
          projectId: activation.config.projectId,
          workspace: directory,
        });
        if (loaded.status === 'ready') {
          context = {
            projectId: loaded.runtime.projectId,
            epoch: loaded.runtime.epoch,
          };
        }
      }
    } catch {
      context = null;
    }
    requirementContexts.set(contextKey, context);
    return context;
  }

  function ownerUid(): number | null {
    return typeof process.getuid === 'function' ? process.getuid() : null;
  }

  function requirementRegistry(
    directory: string,
    key: string,
  ): { readonly registry: RequirementRegistry; readonly epoch: number } | null {
    const context = requirementContext(directory, key);
    const uid = ownerUid();
    if (context === null || uid === null) {
      return null;
    }
    const path = defaultRequirementRegistryPath(context.projectId);
    const existing = requirementRegistries.get(path);
    if (existing !== undefined) {
      return { registry: existing, epoch: context.epoch };
    }
    try {
      const registry = createRequirementRegistry({
        path,
        projectId: context.projectId,
        ownerUid: uid,
        now: () => Date.now(),
      });
      requirementRegistries.set(path, registry);
      return { registry, epoch: context.epoch };
    } catch {
      return null;
    }
  }

  function captureRequirement(
    directory: string,
    key: string,
    text: string,
    egress: 'allowed' | 'denied',
  ): string | null {
    const store = requirementRegistry(directory, key);
    if (store === null) {
      return null;
    }
    try {
      const result = store.registry.captureUserMessage({
        sessionId: safeManagedSessionId(key),
        text,
        egress,
        declaredScope: [],
        actor: 'user',
        capturedBy: 'harness',
        epoch: store.epoch,
      });
      return result.status === 'captured' ? result.digest : null;
    } catch {
      // A failed capture leaves the previous persisted version in place; the
      // managed gate refuses it because no digest was bound for this load.
      return null;
    }
  }

  function requirementBindingKey(directory: string, key: string): string {
    // The length prefix keeps directory/session pairs unambiguous.
    return `${directory.length}:${directory}${key}`;
  }

  /** Only controlled-outside review requires a capture from this plugin load. */
  function requirementNeedsProcessBinding(config: PiManagedConfig): boolean {
    return (
      config.review !== null &&
      config.review.policy.targetEgress === 'controlled-outside'
    );
  }

  function rememberManagedRequirement(
    directory: string,
    key: string,
    digest: string,
  ): void {
    const binding = requirementBindingKey(directory, key);
    managedRequirementDigests.delete(binding);
    managedRequirementDigests.set(binding, digest);
    while (managedRequirementDigests.size > MAX_MANAGED_REQUIREMENT_BINDINGS) {
      const oldest = managedRequirementDigests.keys().next().value;
      if (oldest === undefined || oldest === binding) {
        break;
      }
      managedRequirementDigests.delete(oldest);
    }
  }

  function forgetManagedRequirement(directory: string, key: string): void {
    managedRequirementDigests.delete(requirementBindingKey(directory, key));
  }

  function revokeRequirement(directory: string, key: string): void {
    const store = requirementRegistry(directory, key);
    if (store === null) {
      return;
    }
    try {
      store.registry.revoke(safeManagedSessionId(key));
    } catch {
      // The gate resolves `unavailable` on the next call.
    }
  }

  function requirementState(
    directory: string,
    key: string,
    epoch: number,
    requireProcessBinding: boolean,
  ): HarnessRequirementState {
    const unavailable: HarnessRequirementState = {
      status: 'unavailable',
      frame: null,
      version: null,
      digest: null,
    };
    const store = requirementRegistry(directory, key);
    if (store === null) {
      return unavailable;
    }
    try {
      const resolved = store.registry.resolve(
        safeManagedSessionId(key),
        epoch,
      );
      if (resolved.status !== 'ready' || !requireProcessBinding) {
        return resolved;
      }
      // A controlled-outside confirm only accepts a frame captured through this
      // load's managed interactive input. A persisted `ready` record from
      // another process or plugin load stops as `missing`.
      const bound = managedRequirementDigests.get(
        requirementBindingKey(directory, key),
      );
      if (bound === undefined || bound !== resolved.digest) {
        return { status: 'missing', frame: null, version: null, digest: null };
      }
      return resolved;
    } catch {
      return unavailable;
    }
  }

  const managedGates = new Map<string, ManagedGateState>();
  const runtimeUsed = new Set<string>();
  const managedPending = new Map<
    string,
    { readonly gate: HarnessGate; readonly callId: string }
  >();
  // One bounded, memory-only requirement capture per extension. Frames are
  // keyed by session and only ever created from the direct user prompt.
  const requirementStore = createRequirementSessionStore();
  // Versioned, restart-recovered requirement state for the managed gate. The
  // in-memory store above still backs the advisory literal-command path.
  const requirementRegistries = new Map<string, RequirementRegistry>();
  // Process-local binding from the managed interactive capture to its frame
  // digest. Persisted records survive restarts; this binding does not.
  const managedRequirementDigests = new Map<string, string>();
  const requirementContexts = new Map<
    string,
    { readonly projectId: string; readonly epoch: number } | null
  >();
  const guidanceSessions = new Map<string, GuidanceSessionState>();
  const queuedToolCalls = new Map<string, string>();
  const repairContinuedSessions = new Set<string>();
  const reviewedCompletionDigests = new Map<string, string>();
  let configErrorLogged = false;
  let auditErrorLogged = false;
  let workflowConfigErrorLogged = false;

  function reportConfigErrorOnce(): void {
    if (configErrorLogged) {
      return;
    }
    configErrorLogged = true;
    console.error(
      'Amos Pi adapter: configuration error; constraint logging is disabled until the configuration is repaired.',
    );
  }

  function reportAuditErrorOnce(): void {
    if (auditErrorLogged) {
      return;
    }
    auditErrorLogged = true;
    console.error(
      'Amos Pi adapter: audit write failed; the tool call was not blocked.',
    );
  }

  function reportWorkflowConfigErrorOnce(): void {
    if (workflowConfigErrorLogged) {
      return;
    }
    workflowConfigErrorLogged = true;
    console.error(
      'Amos Pi adapter: workflow gate configuration error; workflow shell actions stay blocked until the configuration is repaired.',
    );
  }

  /**
   * Fail closed for an explicit unsupported strict request. All other shapes
   * keep the existing log-only / workflow behavior. Never throws.
   */
  function strictModeRequested(ctx: ExtensionContext): boolean {
    try {
      return requestsPiStrictMode(ctx.cwd);
    } catch {
      return false;
    }
  }

  function ensureRecorder(directory: string, key: string): LogOnlyRecorder | null {
    const projection = projectionFor(directory, key);
    if (
      projection.status === 'ready' &&
      projection.projection.version === 2 &&
      (!projection.projection.harness.enabled || projection.projection.harness.mode === 'managed')
    ) {
      return null;
    }
    // Do not cache configuration failures: a user may repair .pi/amos.json
    // during the session. The diagnostic is still emitted once per process.
    const existing = recorders.get(directory);
    if (existing !== undefined) {
      return existing;
    }

    const config = readPiConfig(directory);
    if (config === null) {
      // A generated managed projection is a complete enforcement input; the
      // legacy Stage A shadow recorder is not required in that mode.
      if (managedStateFor(directory, key).status === 'enabled') {
        return null;
      }
      reportConfigErrorOnce();
      return null;
    }

    try {
      const recorder = createLogOnlyRecorder({
        rulesPath: config.rulesPath,
        schemaPath: config.schemaPath,
        logPath: config.logPath,
        sessionWorkspace: directory,
        onDiagnostic: reportAuditErrorOnce,
      });
      recorders.set(directory, recorder);
      return recorder;
    } catch {
      reportConfigErrorOnce();
      return null;
    }
  }

  /**
   * Build (or reuse) the enforcing harness gate for one session. Configuration
   * failures are cached as `error` and make the adapter block normalized tool
   * calls; they never silently fall back to log-only.
   */
  function ensureManagedGate(directory: string, key: string): ManagedGateState {
    const cacheKey = `${directory.length}:${directory}${key}`;
    const existing = managedGates.get(cacheKey);
    if (existing !== undefined) {
      return existing;
    }

    const managed = managedStateFor(directory, key);
    if (managed.status === 'absent') {
      const state: ManagedGateState = { status: 'absent' };
      managedGates.set(cacheKey, state);
      return state;
    }
    if (managed.status === 'error') {
      const state: ManagedGateState = { status: 'error', code: managed.code };
      managedGates.set(cacheKey, state);
      return state;
    }

    const activation = readPiActivationGuidanceConfig(directory, projectionFor(directory, key));
    if (activation.status !== 'enabled') {
      const state: ManagedGateState = { status: 'error' };
      managedGates.set(cacheKey, state);
      return state;
    }
    const loaded = loadActivationRuntime({
      snapshotPath: activation.config.snapshotPath,
      projectId: activation.config.projectId,
      workspace: directory,
    });
    if (loaded.status === 'error') {
      const state: ManagedGateState = { status: 'error' };
      managedGates.set(cacheKey, state);
      return state;
    }
    if (
      activation.config.expected !== undefined &&
      (loaded.runtime.activationDigest !== activation.config.expected.activationDigest ||
        loaded.runtime.epoch !== activation.config.expected.epoch ||
        loaded.runtime.snapshot.project.projectConfigVersion !== activation.config.expected.policyVersion)
    ) {
      const state: ManagedGateState = { status: 'error' };
      managedGates.set(cacheKey, state);
      return state;
    }

    try {
      const configured = managed.config;
      let review: HarnessReviewOptions | null = null;
      if (configured.review !== null) {
        const reviewConfig = configured.review;
        // The Jev reviewer is loaded from the shared Jev config entry; a
        // failure here keeps the managed gate at `error` so every call blocks.
        try {
          const jev = loadJevConfig(reviewConfig.jevConfigPath);
          review = {
            reviewer: createJevManagedReviewer({
              provider: jev.assessmentProvider,
              policy: reviewConfig.policy,
              calibration: reviewConfig.calibration,
            }),
            policy: reviewConfig.policy,
            ceilingDigest: reviewConfig.ceilingDigest,
            ...(reviewConfig.grantTtlMs === undefined ? {} : { grantTtlMs: reviewConfig.grantTtlMs }),
          };
        } catch {
          const state: ManagedGateState = {
            status: 'error',
            code: 'reviewer_unavailable',
          };
          managedGates.set(cacheKey, state);
          return state;
        }
      }
      const gate = createHarnessGate({
        activation: loaded.runtime,
        auditPath: configured.auditPath,
        sessionId: safeManagedSessionId(key),
        requirement: () =>
          requirementState(
            directory,
            key,
            loaded.runtime.epoch,
            requirementNeedsProcessBinding(configured),
          ),
        review,
        now: () => Date.now(),
      });
      const loadedAt = new Date().toISOString();
      const state: ManagedGateState = {
        status: 'ready',
        gate,
        runtime: loaded.runtime,
        loadedAt,
      };
      managedGates.set(cacheKey, state);
      const projection = projectionFor(directory, key);
      writeHarnessRuntimeReport({
        directory,
        projectId: loaded.runtime.projectId,
        activationDigest: loaded.runtime.activationDigest,
        epoch: loaded.runtime.epoch,
        policyVersion: loaded.runtime.snapshot.project.projectConfigVersion,
        loadedAt,
        harness: 'pi',
        mode: 'enforcing',
        ...(projection.status === 'ready' && projection.projection.version === 2
          ? { configDigest: projection.projection.configDigest! }
          : {}),
        capabilities: PI_MANAGED_CAPABILITIES,
      });
      while (managedGates.size > MAX_GUIDANCE_SESSIONS) {
        const oldest = managedGates.keys().next().value;
        if (oldest === undefined || oldest === cacheKey) break;
        const evicted = managedGates.get(oldest);
        if (evicted?.status === 'ready') evicted.gate.close();
        managedGates.delete(oldest);
      }
      return state;
    } catch {
      const state: ManagedGateState = { status: 'error' };
      managedGates.set(cacheKey, state);
      return state;
    }
  }

  function forgetManagedPending(key: string): void {
    const prefix = `${key.length}:${key}`;
    for (const composite of managedPending.keys()) {
      if (composite.startsWith(prefix)) {
        managedPending.delete(composite);
      }
    }
  }

  async function managedToolCall(
    normalized: ActionNormalization | null,
    event: ToolCallEvent,
    ctx: ExtensionContext,
  ): Promise<
    | { readonly action: 'allow' }
    | { readonly action: 'block'; readonly code: string }
    | null
  > {
    try {
      const key = sessionKey(ctx);
      const state = ensureManagedGate(ctx.cwd, key);
      if (state.status === 'absent') {
        return null;
      }
      if (state.status === 'error') {
        return {
          action: 'block',
          code: `amos_managed_${state.code ?? 'config_error'}`,
        };
      }
      if (normalized === null || normalized.kind !== 'action') {
        return { action: 'block', code: 'amos_managed_coverage_gap' };
      }
      const callId = readToolCallId(event);
      if (callId === null) {
        return { action: 'block', code: 'amos_managed_missing_call_id' };
      }
      const result = await state.gate.preCall({
        callId,
        action: normalized.action,
      });
      if (result.action === 'block') {
        return { action: 'block', code: `amos_managed_${result.code}` };
      }
      managedPending.set(queuedCallKey(key, callId), {
        gate: state.gate,
        callId,
      });
      const cacheKey = `${ctx.cwd.length}:${ctx.cwd}${key}`;
      if (!runtimeUsed.has(cacheKey)) {
        runtimeUsed.add(cacheKey);
        const projection = projectionFor(ctx.cwd, sessionKey(ctx));
        writeHarnessRuntimeReport({
          directory: ctx.cwd,
          projectId: state.runtime.projectId,
          activationDigest: state.runtime.activationDigest,
          epoch: state.runtime.epoch,
          policyVersion: state.runtime.snapshot.project.projectConfigVersion,
          loadedAt: state.loadedAt,
          lastToolAt: new Date().toISOString(),
          harness: 'pi',
          mode: 'enforcing',
          ...(projection.status === 'ready' && projection.projection.version === 2
            ? { configDigest: projection.projection.configDigest! }
            : {}),
          capabilities: PI_MANAGED_CAPABILITIES,
        });
      }
      return { action: 'allow' };
    } catch {
      return { action: 'block', code: 'amos_managed_error' };
    }
  }

  function safeManagedSessionId(key: string): string {
    if (/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(key)) {
      return key;
    }
    return `session_${createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 32)}`;
  }

  function forgetQueuedCalls(key: string): void {
    for (const [composite, owner] of queuedToolCalls) {
      if (owner === key) {
        queuedToolCalls.delete(composite);
      }
    }
  }

  /**
   * Queue keys include the session because Pi call IDs are only unique within
   * a session. The length prefix keeps the pair encoding unambiguous.
   */
  function queuedCallKey(key: string, toolCallId: string): string {
    return `${key.length}:${key}${toolCallId}`;
  }

  function rememberGuidanceSession(
    key: string,
    state: GuidanceSessionState,
  ): GuidanceSessionState {
    guidanceSessions.delete(key);
    guidanceSessions.set(key, state);
    while (guidanceSessions.size > MAX_GUIDANCE_SESSIONS) {
      const oldest = guidanceSessions.keys().next().value;
      if (oldest === undefined || oldest === key) {
        break;
      }
      guidanceSessions.delete(oldest);
      forgetQueuedCalls(oldest);
    }
    return state;
  }

  /**
   * Managed mode binds execution and injection to the same loaded activation
   * runtime. Tests and legacy callers can still inject `createSession`.
   */
  function createSessionFor(directory: string, key: string): InjectorSession {
    if (overrides?.createSession !== undefined) {
      return dependencies.createSession(directory, key);
    }
    const managed = managedStateFor(directory, key);
    if (managed.status === 'enabled') {
      const state = ensureManagedGate(directory, key);
      return state.status === 'ready'
        ? state.runtime.injectorSession(Date.now)
        : createEmptyAdvisorySession();
    }
    if (managed.status === 'error') {
      return createEmptyAdvisorySession();
    }
    return dependencies.createSession(directory, key);
  }

  /** One advisory injector session per real session key. */
  function guidanceSession(
    key: string,
    directory: string,
  ): GuidanceSessionState {
    const existing = guidanceSessions.get(key);
    if (existing !== undefined) {
      return existing;
    }
    return rememberGuidanceSession(key, {
      injector: createSessionFor(directory, key),
      committedRuleIds: new Set<string>(),
    });
  }

  function commitGuidance(
    state: GuidanceSessionState,
    block: InjectionBlock,
  ): void {
    state.injector.commit(block);
    for (const id of block.ruleIds) {
      state.committedRuleIds.add(id);
    }
  }

  function rememberQueuedCall(key: string, toolCallId: string): void {
    const composite = queuedCallKey(key, toolCallId);
    queuedToolCalls.delete(composite);
    queuedToolCalls.set(composite, key);
    while (queuedToolCalls.size > MAX_QUEUED_TOOL_CALLS) {
      const oldest = queuedToolCalls.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      queuedToolCalls.delete(oldest);
    }
  }

  function guidanceIsEnabled(ctx: ExtensionContext): boolean {
    const projection = projectionFor(ctx.cwd, sessionKey(ctx));
    if (
      projection.status === 'ready' &&
      projection.projection.version === 2 &&
      (!projection.projection.harness.enabled || !projection.projection.harness.advisoryInjection)
    ) {
      return false;
    }
    // Managed mode uses the activation advisory projection independently of
    // the optional engineering workflow gate.
    if (managedStateFor(ctx.cwd, sessionKey(ctx)).status === 'enabled') {
      return true;
    }
    const state = readPiWorkflowGateState(ctx.cwd, projectionFor(ctx.cwd, sessionKey(ctx)));
    if (state.status === 'error') {
      reportWorkflowConfigErrorOnce();
      return false;
    }
    return (
      state.status === 'enabled' &&
      state.config !== null &&
      state.config.guidance
    );
  }

  /**
   * Advisory area queueing runs in its own guard: no injector failure may
   * affect the audit record or a shell gate decision.
   */
  function queueAdvisory(
    normalized: ActionNormalization | null,
    event: ToolCallEvent,
    ctx: ExtensionContext,
  ): void {
    try {
      if (normalized === null || normalized.kind !== 'action') {
        return;
      }
      const { tool, operation, target } = normalized.action;
      const normalizedTool = tool.toLowerCase();
      const managedMode = managedStateFor(ctx.cwd, sessionKey(ctx)).status === 'enabled';
      if (
        !operation.startsWith('file_') ||
        !['read', 'write', 'edit', 'grep', 'find', 'ls'].includes(normalizedTool) ||
        (!managedMode && operation !== 'file_write')
      ) {
        return;
      }
      if (!guidanceIsEnabled(ctx)) {
        return;
      }

      const toolCallId = readToolCallId(event);
      if (toolCallId === null) {
        return;
      }
      const key = sessionKey(ctx);
      const state = guidanceSession(key, ctx.cwd);
      if (state.injector.queueAction({ tool, operation, target }, ctx.cwd)) {
        rememberQueuedCall(key, toolCallId);
      }
    } catch {
      // Advisory only: a throw must not change recording or the shell decision.
    }
  }

  function recordToolCall(
    normalized: ActionNormalization | null,
    event: ToolCallEvent,
    ctx: ExtensionContext,
  ): void {
    const now = Date.now();
    const started = performance.now();
    const fallback: ActionNormalization = {
      kind: 'error',
      error: 'engine_error',
      action: {
        tool: fallbackToolName(event),
        operation: 'unknown',
        target: 'unknown',
      },
    };
    try {
      const recorder = ensureRecorder(ctx.cwd, sessionKey(ctx));
      if (recorder !== null) {
        recorder.record(normalized ?? fallback, now, started);
      }
    } catch {
      try {
        // Unexpected normalization/recording failures still leave an audit
        // trail. Configuration failures have no recorder and stay silent.
        const recorder = ensureRecorder(ctx.cwd, sessionKey(ctx));
        if (recorder !== null) {
          recorder.record(fallback, now, started);
        }
      } catch {
        // Pi blocks a tool call when a hook throws. Log-only stays passive.
      }
    }
  }

  function recordUserBash(event: UserBashEvent, ctx: ExtensionContext): void {
    const now = Date.now();
    const started = performance.now();
    try {
      const recorder = ensureRecorder(ctx.cwd, sessionKey(ctx));
      if (recorder !== null) {
        recorder.record(normalizePiUserBash(event, ctx.cwd), now, started);
      }
    } catch {
      try {
        const recorder = ensureRecorder(ctx.cwd, sessionKey(ctx));
        if (recorder !== null) {
          recorder.record(
            {
              kind: 'error',
              error: 'engine_error',
              action: {
                tool: 'user_bash',
                operation: 'unknown',
                target: 'unknown',
              },
            },
            now,
            started,
          );
        }
      } catch {
        // A user shell must run exactly as it would without this extension.
      }
    }
  }

  function sessionKey(ctx: ExtensionContext): string {
    try {
      const id = ctx.sessionManager?.getSessionId();
      if (isNonBlankString(id)) {
        return id;
      }
    } catch {
      // Fall back to the session workspace below.
    }
    return ctx.cwd;
  }

  function readToolCallId(event: unknown): string | null {
    try {
      if (isRecord(event) && isNonBlankString(event.toolCallId)) {
        return event.toolCallId;
      }
    } catch {
      // A throwing getter cannot identify a queued call.
    }
    return null;
  }

  function readCommand(event: unknown): string | null {
    try {
      if (!isRecord(event) || !isRecord(event.input)) {
        return null;
      }
      const command = event.input.command;
      return typeof command === 'string' && command.length > 0
        ? command
        : null;
    } catch {
      return null;
    }
  }

  function confirmationMessage(command: string): string {
    // The raw command is intentionally confined to this interactive prompt.
    return `Amos workflow gate: this shell command requires confirmation.\n\n${command}`;
  }

  type ShellGateEvaluation =
    | { readonly outcome: 'allow' }
    | { readonly outcome: 'block'; readonly code: string }
    | {
        readonly outcome: 'assessed';
        readonly config: WorkflowGateConfig;
        readonly assessment: ShellAssessment;
      };

  /**
   * Deterministic part of the shell gate. Returns the assessed plan (or an
   * ordinary allow/block) without any confirmation prompt or semantic
   * assessment, so the direct-user literal path can reuse it.
   */
  async function evaluateShellGate(
    command: string | null,
    dialect: ShellDialect,
    ctx: ExtensionContext,
  ): Promise<ShellGateEvaluation> {
    const state = readPiWorkflowGateState(ctx.cwd, projectionFor(ctx.cwd, sessionKey(ctx)));
    if (state.status === 'absent') {
      return { outcome: 'allow' };
    }
    if (state.status === 'error' || state.config === null) {
      reportWorkflowConfigErrorOnce();
      return { outcome: 'block', code: WORKFLOW_CONFIG_ERROR };
    }
    if (!state.config.shellGate) {
      return { outcome: 'allow' };
    }
    if (command === null) {
      return { outcome: 'block', code: WORKFLOW_SHELL_DENIED };
    }

    let settings: PiShellSettings;
    try {
      settings = dependencies.getSettings();
    } catch {
      reportWorkflowConfigErrorOnce();
      return { outcome: 'block', code: WORKFLOW_CONFIG_ERROR };
    }

    let assessment: ShellAssessment;
    try {
      assessment = dependencies.assessShellCommand(command, {
        cwd: ctx.cwd,
        dialect,
        ...(settings.shellPath === undefined
          ? {}
          : { shellPath: settings.shellPath }),
        ...(settings.shellCommandPrefix === undefined
          ? {}
          : { commandPrefix: settings.shellCommandPrefix }),
      });
    } catch {
      reportWorkflowConfigErrorOnce();
      return { outcome: 'block', code: WORKFLOW_CONFIG_ERROR };
    }

    return { outcome: 'assessed', config: state.config, assessment };
  }

  async function confirmShell(
    command: string,
    ctx: ExtensionContext,
  ): Promise<boolean> {
    try {
      return (
        ctx.hasUI === true &&
        (await ctx.ui.confirm(
          'Amos workflow gate',
          confirmationMessage(command),
        )) === true
      );
    } catch {
      return false;
    }
  }

  function sessionRequirement(
    ctx: ExtensionContext,
  ): RequirementFrame | null {
    try {
      return requirementStore.current(sessionKey(ctx));
    } catch {
      return null;
    }
  }

  function modelAction(dialect: ShellDialect) {
    return {
      tool: dialect,
      operation: 'shell_input',
      target: 'unknown',
    };
  }

  /**
   * Safe semantic context: only the assessment classification and bounded
   * canonical operation descriptors. Raw command text, arguments, redirect
   * targets, prompt text, file contents, and credentials never enter here.
   */
  function modelActionContext(
    assessment: ShellAssessment,
  ): AssessmentContext {
    const source = assessment.operations.slice(
      0,
      MAX_ASSESSMENT_CONTEXT_OPERATIONS,
    );
    const operations = source.map((operation) => ({
      program: operation.program,
      effect: operation.effect,
      reason: operation.reason,
    }));

    // Keep a compact summary of the strictest operation for simple readers.
    let strictest: (typeof source)[number] | undefined;
    let strictestRank = -1;
    for (const operation of source) {
      const rank = operationVerdictRank(operation.verdict);
      if (rank > strictestRank) {
        strictest = operation;
        strictestRank = rank;
      }
    }

    return {
      assessment: {
        kind: assessment.kind,
        reason: assessment.reason,
      },
      operation:
        strictest === undefined
          ? { program: 'unknown', effect: 'unknown' }
          : { program: strictest.program, effect: strictest.effect },
      operations,
    };
  }

  function operationVerdictRank(
    verdict: ShellAssessment['verdict'],
  ): number {
    return verdict === 'deny' ? 2 : verdict === 'confirm' ? 1 : 0;
  }

  /** Best-effort provenance entry; never changes the gate decision. */
  function recordActionAssessment(
    ctx: ExtensionContext,
    dialect: ShellDialect,
    shellAssessment: ShellAssessment,
    result: CombinedAssessmentResult,
    requirement: RequirementFrame | null,
    assessmentRequired?: boolean,
  ): void {
    try {
      const recorder = ensureRecorder(ctx.cwd, sessionKey(ctx));
      if (recorder === null) {
        return;
      }
      recorder.recordAssessment(
        modelAction(dialect),
        buildJevAssessmentAudit({
          requirement,
          shellAssessment,
          result,
          assessmentRequired,
        }),
      );
    } catch {
      // Audit is a separate best-effort path.
    }
  }

  /**
   * Optional Jev sensor for a model-authored shell action.
   *
   * The provider is only called when a current requirement frame exists, and
   * its facts must be bound to that exact frame. Required assessments fail
   * closed on every missing frame, configuration, provider, or egress error.
   */
  async function assessModelAction(
    shellAssessment: ShellAssessment,
    config: WorkflowGateConfig,
    dialect: ShellDialect,
    ctx: ExtensionContext,
  ): Promise<ShellAssessment['verdict']> {
    const requirement = sessionRequirement(ctx);

    let loaded: LoadedJevConfig;
    try {
      if (config.jevConfigPath === null) {
        throw new Error('workflow_config_error');
      }
      loaded = dependencies.loadJevConfig(config.jevConfigPath);
    } catch {
      recordActionAssessment(
        ctx,
        dialect,
        shellAssessment,
        { verdict: 'deny', error: 'assessment_failed' },
        requirement,
      );
      return 'deny';
    }

    if (requirement === null) {
      const verdict = loaded.config.assessmentRequired
        ? 'deny'
        : shellAssessment.verdict;
      // No error/facts: the builder records `requirement_unavailable`.
      recordActionAssessment(
        ctx,
        dialect,
        shellAssessment,
        { verdict },
        null,
        loaded.config.assessmentRequired,
      );
      return verdict;
    }

    const result = await combineWithAssessment({
      deterministic: shellAssessment.verdict,
      provider: loaded.assessmentProvider,
      action: modelAction(dialect),
      context: modelActionContext(shellAssessment),
      requirement,
      policy: loaded.config.policy,
      assessmentRequired: loaded.config.assessmentRequired,
      ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
    });

    recordActionAssessment(
      ctx,
      dialect,
      shellAssessment,
      result,
      requirement,
      loaded.config.assessmentRequired,
    );

    // `log` is non-blocking and only reachable from a malformed combination;
    // treat it as allow in the shell vocabulary.
    return result.verdict === 'log' ? 'allow' : result.verdict;
  }

  async function decideShell(
    command: string | null,
    dialect: ShellDialect,
    ctx: ExtensionContext,
  ): Promise<GateDecision> {
    const gate = await evaluateShellGate(command, dialect, ctx);
    if (gate.outcome === 'allow') {
      return ALLOW;
    }
    if (gate.outcome === 'block') {
      return block(gate.code);
    }

    const { config, assessment } = gate;
    if (assessment.verdict === 'deny') {
      return block(WORKFLOW_SHELL_DENIED);
    }

    let verdict: ShellAssessment['verdict'] = assessment.verdict;
    if (config.actionAssessment && assessment.kind === 'plan') {
      verdict = await assessModelAction(assessment, config, dialect, ctx);
    }

    if (verdict === 'deny') {
      return block(WORKFLOW_SHELL_DENIED);
    }
    if (verdict !== 'confirm') {
      return ALLOW;
    }
    return (await confirmShell(command ?? '', ctx))
      ? ALLOW
      : block(WORKFLOW_SHELL_CONFIRMATION_REQUIRED);
  }

  function requestReviewContinuation(
    ctx: ExtensionContext,
    issues: readonly string[],
  ): AgentBeforeSettleEventResult | undefined {
    const key = sessionKey(ctx);
    if (repairContinuedSessions.has(key)) {
      try {
        if (ctx.hasUI) {
          ctx.ui.notify(
            'Amos workflow review: repair cycle already used; manual review is required.',
            'warning',
          );
        }
      } catch {
        // Notification is best effort. No additional continuation is allowed.
      }
      return undefined;
    }
    repairContinuedSessions.add(key);

    const feedback = buildReviewFeedback(issues);
    return {
      entries: [
        {
          type: 'custom_message',
          customType: WORKFLOW_REVIEW_CUSTOM_TYPE,
          content: feedback,
          display: false,
        },
      ],
      continue: true,
    };
  }

  async function evaluateCompletion(
    ctx: ExtensionContext,
  ): Promise<AgentBeforeSettleEventResult | undefined> {
    const state = readPiWorkflowGateState(ctx.cwd, projectionFor(ctx.cwd, sessionKey(ctx)));
    if (state.status === 'absent') {
      return undefined;
    }
    if (state.status === 'error' || state.config === null) {
      reportWorkflowConfigErrorOnce();
      return requestReviewContinuation(ctx, ['workflow_configuration_error']);
    }
    if (!state.config.completionReview) {
      return undefined;
    }

    let review: ChangeReviewResult;
    try {
      review = await dependencies.createChangeReview({
        cwd: ctx.cwd,
        runChecks: true,
      });
    } catch {
      return requestReviewContinuation(ctx, ['change_review_unavailable']);
    }

    const session = sessionKey(ctx);
    if (reviewedCompletionDigests.get(session) === review.digest) {
      return undefined;
    }
    reviewedCompletionDigests.set(session, review.digest);

    const issues: string[] = [];
    for (const check of Array.isArray(review.checks) ? review.checks : []) {
      if (check.ok !== true) {
        issues.push(`local_check_failed: ${check.id}`);
      }
    }

    if (issues.length === 0) {
      if (review.egress.reason === 'no_changes') {
        return undefined;
      }
      if (review.egress.eligible !== true) {
        issues.push(`change_review_ineligible: ${review.egress.reason}`);
      } else {
        await appendEngineeringIssues(ctx, review, state.config, issues);
      }
    }

    if (issues.length === 0) {
      return undefined;
    }
    return requestReviewContinuation(ctx, issues);
  }

  /**
   * Jev still consumes guidance packs. Convert the committed injected rule IDs
   * for this session only; no second selection path exists.
   */
  function reviewGuidance(ctx: ExtensionContext) {
    try {
      const state = guidanceSessions.get(sessionKey(ctx));
      if (state === undefined) {
        return guidancePacksForRuleIds([]);
      }
      return guidancePacksForRuleIds([...state.committedRuleIds]);
    } catch {
      return guidancePacksForRuleIds([]);
    }
  }

  async function appendEngineeringIssues(
    ctx: ExtensionContext,
    review: ChangeReviewResult,
    config: WorkflowGateConfig,
    issues: string[],
  ): Promise<void> {
    if (config.jevConfigPath === null) {
      issues.push('engineering_review_error: config');
      return;
    }

    let loaded: LoadedJevConfig;
    try {
      loaded = dependencies.loadJevConfig(config.jevConfigPath);
    } catch {
      // A load failure must hold for review; it is not a pass.
      issues.push('engineering_review_error: config');
      return;
    }

    const guidance = reviewGuidance(ctx);

    let result: EngineeringReviewResult;
    try {
      result = await dependencies.reviewEngineeringChange({
        client: loaded.systemOneClient,
        diff: review.egress,
        guidance,
        policy: loaded.config.policy,
        ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
      });
    } catch {
      issues.push('engineering_review_error: assessment_failed');
      return;
    }

    if (result.status !== 'pass') {
      issues.push(`engineering_review_${result.status}: ${result.reason}`);
    }
  }

  function reportProjectionConfiguration(directory: string, key: string): void {
    const projection = projectionFor(directory, key);
    if (projection.status === 'ready' && projection.projection.version === 2) {
      const current = projection.projection;
      if (!current.harness.enabled) {
        writeHarnessRuntimeReport({
          directory,
          projectId: current.projectId,
          activationDigest: current.activationDigest,
          epoch: current.epoch,
          policyVersion: current.policyVersion,
          loadedAt: new Date().toISOString(),
          harness: 'pi',
          mode: 'disabled',
          configDigest: current.configDigest!,
          capabilities: {},
        });
        return;
      }
      if (current.harness.mode === 'log-only') {
        if (ensureRecorder(directory, key) === null) return;
        writeHarnessRuntimeReport({
          directory,
          projectId: current.projectId,
          activationDigest: current.activationDigest,
          epoch: current.epoch,
          policyVersion: current.policyVersion,
          loadedAt: new Date().toISOString(),
          harness: 'pi',
          mode: 'log-only',
          configDigest: current.configDigest!,
          capabilities: {},
        });
        return;
      }
      ensureManagedGate(directory, key);
      return;
    }
    ensureRecorder(directory, key);
    if (managedStateFor(directory, key).status === 'enabled') {
      ensureManagedGate(directory, key);
    }
  }

  pi.on('session_start', (event, ctx) => {
    try {
      reportProjectionConfiguration(ctx.cwd, sessionKey(ctx));
    } catch {
      // Initialization is best-effort; tool hooks retry ensure if needed.
    }
    try {
      const key = sessionKey(ctx);
      // A reload, resume, fork, or new session never inherits the interactive
      // capture from an earlier load.
      forgetManagedRequirement(ctx.cwd, key);
      // Only a genuinely new session resets advisory state. A reload or resume
      // keeps the existing injector session for this key when one exists.
      if (!isRecord(event) || event.reason !== 'new') {
        return;
      }
      guidanceSessions.delete(key);
      forgetQueuedCalls(key);
      forgetManagedPending(key);
      requirementStore.clear(key);
    } catch {
      // A failed reset leaves the previous advisory state in place.
    }
  });

  // before_agent_start.prompt has already expanded file-backed templates and
  // skills. Only the interactive input hook supplies a direct managed turn.
  pi.on('input', (event, ctx) => {
    const key = sessionKey(ctx);
    const managed = managedStateFor(ctx.cwd, key);
    if (managed.status !== 'enabled') return;
    if (event.source === 'interactive') {
      try {
        const egress = managed.config.requirementEgress;
        requirementStore.captureUserMessage(key, event.text, egress);
        const digest = captureRequirement(ctx.cwd, key, event.text, egress);
        if (digest !== null) {
          if (requirementNeedsProcessBinding(managed.config)) {
            rememberManagedRequirement(ctx.cwd, key, digest);
          } else {
            forgetManagedRequirement(ctx.cwd, key);
          }
          return;
        }
      } catch {
        // Invalid turns invalidate the previous requirement as well.
      }
    }
    forgetManagedRequirement(ctx.cwd, key);
    requirementStore.clear(key);
    revokeRequirement(ctx.cwd, key);
  });

  pi.on('before_agent_start', (event, ctx) => {
    try {
      const key = sessionKey(ctx);
      const managedActive = managedStateFor(ctx.cwd, key).status === 'enabled';
      if (event.messageType !== 'user') {
        // Custom-message runs skip `input`; they are a new non-interactive turn
        // and must not inherit the preceding interactive capture.
        if (managedActive) {
          forgetManagedRequirement(ctx.cwd, key);
          requirementStore.clear(key);
          revokeRequirement(ctx.cwd, key);
        }
        return undefined;
      }

      const rawSections = event.systemPromptOptions?.sections;
      const sections = isRecord(rawSections) ? rawSections : null;
      const removeSection = (): void => {
        if (sections !== null) {
          delete sections[WORKFLOW_GUIDANCE_SECTION];
        }
      };

      const state = readPiWorkflowGateState(ctx.cwd, projectionFor(ctx.cwd, sessionKey(ctx)));
      if (state.status === 'error') {
        reportWorkflowConfigErrorOnce();
      }

      // Capture the direct user turn before any advisory selection. Only a
      // real user message creates a frame; invalid or oversized turns drop the
      // old one so it can never be reused for a later action.
      const actionAssessmentConfig =
        state.status === 'enabled' &&
        state.config !== null &&
        state.config.actionAssessment
          ? state.config
          : null;
      if (!managedActive && actionAssessmentConfig !== null) {
        try {
          requirementStore.captureUserMessage(
            key,
            typeof event.prompt === 'string' ? event.prompt : '',
            actionAssessmentConfig.requirementEgress,
          );
          captureRequirement(
            ctx.cwd,
            key,
            typeof event.prompt === 'string' ? event.prompt : '',
            actionAssessmentConfig.requirementEgress,
          );
        } catch {
          requirementStore.clear(key);
          revokeRequirement(ctx.cwd, key);
        }
      } else if (!managedActive) {
        requirementStore.clear(key);
      }
      if (!guidanceIsEnabled(ctx)) {
        removeSection();
        return undefined;
      }

      const guidance = guidanceSession(key, ctx.cwd);
      const block = guidance.injector.selectPrompt(
        typeof event.prompt === 'string' ? event.prompt : '',
      );
      if (block.text.length === 0 || sections === null) {
        // No new text: remove only our stale namespaced section.
        removeSection();
        return undefined;
      }

      // Overwrite only this namespaced entry, then commit only if the write
      // actually landed. Every other section and custom message stays as is.
      sections[WORKFLOW_GUIDANCE_SECTION] = block.text;
      if (sections[WORKFLOW_GUIDANCE_SECTION] !== block.text) {
        return undefined;
      }
      commitGuidance(guidance, block);
    } catch {
      // Guidance is advisory and must never echo the prompt or block the run.
    }
    return undefined;
  });

  pi.on('tool_call', async (event, ctx) => {
    // An ordinary extension cannot host strict mode. Block before any audit,
    // advisory, Jev, or literal-grant path so the request never degrades into
    // an unguarded log-only run.
    if (strictModeRequested(ctx)) {
      return { block: true, reason: AMOS_STRICT_REQUIRES_CONTROLLED_HOST };
    }

    // Normalize once and reuse the result for the audit record and advisory
    // queue. A normalization failure still produces the engine_error record.
    let normalized: ActionNormalization | null = null;
    try {
      normalized = normalizePiToolCall(event, ctx.cwd);
    } catch {
      normalized = null;
    }

    recordToolCall(normalized, event, ctx);
    queueAdvisory(normalized, event, ctx);

    // Enforcing managed mode, when explicitly configured, is authoritative for
    // normalized tool calls. It never falls back to the log-only recorder or
    // the separate engineering shell gate.
    const managed = await managedToolCall(normalized, event, ctx);
    if (managed !== null) {
      return managed.action === 'block'
        ? { block: true, reason: managed.code }
        : undefined;
    }

    const tool = fallbackToolName(event);
    if (tool !== 'bash' && tool !== 'powershell') {
      return undefined;
    }

    const decision = await decideShell(
      readCommand(event),
      tool === 'powershell' ? 'powershell' : 'bash',
      ctx,
    );
    return decision.action === 'block'
      ? { block: true, reason: decision.code }
      : undefined;
  });

  pi.on('tool_result', (event: ToolResultEvent, ctx: ExtensionContext) => {
    try {
      const toolCallId = readToolCallId(event);
      if (toolCallId === null) {
        return undefined;
      }
      const key = sessionKey(ctx);
      const composite = queuedCallKey(key, toolCallId);

      // Close the managed authorization with a separate result entry. A
      // blocked call never reaches this hook and has no allowed result.
      const managed = managedPending.get(composite);
      if (managed !== undefined) {
        managedPending.delete(composite);
        managed.gate.recordResult(
          managed.callId,
          event.isError ? 'failed' : 'executed',
          event.isError ? 'tool_error' : undefined,
        );
      }

      const owner = queuedToolCalls.get(composite);
      if (owner === undefined) {
        return undefined;
      }
      queuedToolCalls.delete(composite);
      // The composite key already binds the session; keep the identity check
      // as a defensive guard before touching that session's injector state.
      if (owner !== key) {
        return undefined;
      }

      const state = guidanceSessions.get(owner);
      if (state === undefined) {
        return undefined;
      }

      const block = state.injector.selectPendingArea();
      if (block === null) {
        return undefined;
      }
      if (block.text.length === 0 || block.ruleIds.length === 0) {
        // Retire an empty area block without emitting anything. Committing it
        // marks the area injected so it is never selected again.
        commitGuidance(state, block);
        return undefined;
      }

      const content = event.content;
      if (!Array.isArray(content)) {
        return undefined;
      }
      // Append one independent text block; every existing block is untouched.
      const appended = [
        ...content,
        { type: 'text' as const, text: block.text },
      ];
      const result: ToolResultEventResult = { content: appended };
      // Returning only `content` would drop structured content in Pi.
      if (event.structuredContent !== undefined) {
        result.structuredContent = event.structuredContent;
      }

      // Commit only after the appended result is fully formed.
      commitGuidance(state, block);
      return result;
    } catch {
      // Advisory injection never changes the tool result or a gate verdict.
      return undefined;
    }
  });

  pi.on('user_bash', async (event, ctx) => {
    // Same unsupported-host posture as `tool_call`, but Pi has no block result
    // for direct user shells, so the fixed code is thrown before any shell
    // assessment, Jev call, or literal grant.
    if (strictModeRequested(ctx)) {
      throw new Error(AMOS_STRICT_REQUIRES_CONTROLLED_HOST);
    }

    recordUserBash(event, ctx);

    let command: string | null = null;
    try {
      command = isRecord(event) && isNonBlankString(event.command)
        ? event.command
        : null;
    } catch {
      command = null;
    }

    const gate = await evaluateShellGate(command, 'bash', ctx);
    if (gate.outcome === 'allow') {
      return undefined;
    }
    if (gate.outcome === 'block') {
      // Pi has no first-class block result for user_bash, so a fixed-code
      // error is the only non-leaking way to stop local execution.
      throw new Error(gate.code);
    }

    const assessment = gate.assessment;
    if (assessment.verdict === 'deny') {
      throw new Error(WORKFLOW_SHELL_DENIED);
    }

    // Direct-user literal commands are a structural path: never Jev, and only
    // the command the human typed can bind to the freshly captured frame.
    const key = sessionKey(ctx);
    let grant: UserLiteralGrant | null = null;
    try {
      grant = requirementStore.captureUserLiteral(key, command ?? '').grant;
    } catch {
      // A failed literal capture must not leave an older prompt available for
      // a later model action.
      requirementStore.clear(key);
      grant = null;
    }

    if (grant !== null) {
      const finalVerdict = applyUserLiteralGrant(grant, assessment, key);
      try {
        const recorder = ensureRecorder(ctx.cwd, sessionKey(ctx));
        if (recorder !== null) {
          recorder.recordAssessment(
            { tool: 'user_bash', operation: 'shell_input', target: 'unknown' },
            buildUserLiteralGrantAudit({
              grant,
              shellAssessment: assessment,
              finalVerdict,
              requirement: sessionRequirement(ctx),
            }),
          );
        }
      } catch {
        // The grant is harness-captured; audit stays best effort.
      }

      if (finalVerdict === 'deny') {
        throw new Error(WORKFLOW_SHELL_DENIED);
      }
      // A valid literal grant resolves every non-deny verdict; no UI prompt.
      return undefined;
    }

    // Capture or binding failure falls back to ordinary confirmation behavior
    // without consulting any older frame.
    if (assessment.verdict === 'confirm') {
      const confirmed = await confirmShell(command ?? '', ctx);
      if (!confirmed) {
        throw new Error(WORKFLOW_SHELL_CONFIRMATION_REQUIRED);
      }
    }
    return undefined;
  });

  pi.on('agent_before_settle', async (event, ctx) => {
    if (!isRecord(event) || event.outcome !== 'completed') {
      return undefined;
    }

    try {
      return await evaluateCompletion(ctx);
    } catch {
      return requestReviewContinuation(ctx, ['workflow_review_internal_error']);
    }
  });
}

function buildReviewFeedback(issues: readonly string[]): string {
  const safeIssues = issues
    .filter((issue): issue is string => typeof issue === 'string')
    .slice(0, 8)
    .map((issue) => `- ${issue.slice(0, 120)}`);

  return [
    'Amos workflow review: completion is held for one local repair cycle.',
    'This feedback is advisory and is not an approval or a security verdict.',
    ...safeIssues,
    'Address the findings, then finish the run again.',
  ].join('\n');
}
