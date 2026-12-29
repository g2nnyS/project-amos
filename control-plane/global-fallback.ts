/**
 * Workspace-independent fallback artifact for workspaces that are not
 * registered in the governance console.
 *
 * The artifact carries the published global layer and resolved global
 * settings. It does not contain a compiled activation snapshot because a
 * snapshot binds the exact workspace (`${SESSION_WORKSPACE}` expansion and
 * identity digest). Adapters compile the workspace-specific snapshot from the
 * exported catalog and template, using the same pure compiler as publication.
 */

import type { ActivationCompilerOptions, ProjectActivationInput } from '../activation/types.ts';
import type { CalibrationEvidence, ReviewerPolicy } from '../review/calibration.ts';
import type { GlobalHarnessConfig, ProjectConfig } from './contracts.ts';

export const GLOBAL_FALLBACK_FORMAT = 'amos-global-fallback' as const;
export const GLOBAL_FALLBACK_VERSION = 1 as const;

export interface GlobalFallbackReview {
  readonly reviewer: 'jev';
  readonly jevConfigPath: string;
  readonly policy: ReviewerPolicy;
  readonly calibration: CalibrationEvidence;
  readonly ceilingDigest: string;
  readonly grantTtlMs?: number;
}

export interface GlobalFallbackManaged {
  readonly enabled: boolean;
  readonly auditPath: string;
  readonly requirementEgress: 'allowed' | 'denied';
  readonly grantTtlMs: number;
  readonly reviewer: 'jev' | null;
  readonly jevConfigPath: string | null;
  readonly review: GlobalFallbackReview | null;
}

export interface GlobalFallbackWorkflowGate {
  readonly enabled: boolean;
  readonly guidance: boolean;
  readonly shellGate: boolean;
  readonly completionReview: boolean;
  readonly jevConfigPath: string | null;
  readonly actionAssessment: boolean;
  readonly requirementEgress: 'allowed' | 'denied';
}

export interface GlobalFallbackActivation {
  readonly compiler: ActivationCompilerOptions;
  readonly project: Omit<ProjectActivationInput, 'projectId' | 'workspace'>;
}

export interface GlobalFallbackRuntime {
  readonly harness: GlobalHarnessConfig;
  readonly managed: GlobalFallbackManaged;
  readonly workflowGate: GlobalFallbackWorkflowGate;
  readonly tightening: ProjectConfig['tightening'];
  readonly rollout: ProjectConfig['rollout'];
}

export interface GlobalFallbackArtifact {
  readonly format: typeof GLOBAL_FALLBACK_FORMAT;
  readonly version: typeof GLOBAL_FALLBACK_VERSION;
  readonly generatedAt: string;
  readonly globalVersion: number | null;
  readonly configDigest: string;
  readonly activation: GlobalFallbackActivation;
  readonly runtime: GlobalFallbackRuntime;
}
