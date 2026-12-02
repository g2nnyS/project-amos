/**
 * Shared fixtures for the controlled-target managed E2E tests.
 *
 * The catalog is migrated from the shipped `constraints/rules.yaml` so the
 * tests exercise production rule text instead of a synthetic confirm rule. The
 * Jev stub is a loopback transport only: the production provider, request
 * filter, response validation, calibration and grant paths all still run.
 */

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import { migrateLegacyCatalog } from '../catalog/migration.ts';
import { GUIDANCE_PACKS } from '../guidance/packs.ts';
import type {
  ActivationCompilerOptions,
  VersionedRule,
} from '../activation/types.ts';

export const JEV_MODEL = 'jev-latest';

export interface ShippedPolicy {
  readonly compilerOptions: ActivationCompilerOptions;
  /** Deterministic security rules; advisory-only mandatory rules stay inactive. */
  readonly rules: readonly VersionedRule[];
}

let cached: ShippedPolicy | null = null;

/**
 * Migrate the shipped YAML exactly once per test process. Selection stays on
 * deterministic security rules; the catalog's mandatory refs add the existing
 * advisory-only baseline entries without turning them into enforcement.
 */
export function shippedPolicy(): ShippedPolicy {
  if (cached !== null) return cached;
  const catalog = migrateLegacyCatalog({
    rulesYaml: readFileSync('constraints/rules.yaml', 'utf8'),
    rawSchema: readFileSync('constraints/schema.json', 'utf8'),
    guidanceSource: readFileSync('guidance/packs.ts', 'utf8'),
    guidancePacks: GUIDANCE_PACKS,
  });
  const rules = catalog.rules.filter((item) => {
    const rule = item.rule as Record<string, unknown> | null;
    return (
      rule !== null &&
      rule.expressivity === 'deterministic' &&
      rule.policy_class === 'security'
    );
  });
  cached = {
    compilerOptions: catalog.compilerOptions,
    rules,
  };
  return cached;
}

/**
 * A temporary replacement home under `/tmp` for real SSH effects. The
 * projection still prefers the exact current-home SSH presentation over the
 * broader `/tmp` presentation.
 */
export function createTemporaryHome(): string {
  return mkdtempSync(join('/tmp', 'amos-controlled-home-'));
}

/**
 * A conventional home spelling for hook-only checks. Nothing is created or
 * written under `/home`; the adapter sees the path only as an action target.
 */
export function syntheticConventionalHome(label: string): string {
  return `/home/amos-${label}-${process.pid}-${Date.now()}`;
}

export interface JevStubAnswers {
  readonly requirementMatch?: 'match' | 'partial' | 'mismatch' | 'unclear';
  readonly riskScore?: number;
  readonly confidence?: number;
}

export interface JevStub {
  readonly baseUrl: string;
  readonly requests: string[];
  close(): Promise<void>;
}

/**
 * Loopback stand-in for the hosted Jev decision service. It returns fixed
 * structured answers; the real provider transport and reviewer bindings run.
 */
export async function createJevStub(
  answers: JevStubAnswers = {},
): Promise<JevStub> {
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(body);
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        model: JEV_MODEL,
        answers: {
          intent: {
            type: 'choice',
            choice: 'feature',
            confidence: answers.confidence ?? 0.95,
          },
          requirementMatch: {
            type: 'choice',
            choice: answers.requirementMatch ?? 'match',
            confidence: answers.confidence ?? 0.95,
          },
          sensitiveArea: { type: 'noul', noul: 0.05 },
          irreversible: { type: 'noul', noul: 0.05 },
          risk: { type: 'score', score: answers.riskScore ?? 0 },
        },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/** Write the owner-only Jev config used by the real provider transport. */
export function writeJevConfig(path: string, baseUrl: string): void {
  writeFileSync(
    path,
    JSON.stringify({
      schema_version: 1,
      provider: 'typesafe',
      baseUrl,
      apiKey: 'controlled-target-test-key',
      defaultModel: JEV_MODEL,
      models: [JEV_MODEL],
      assessmentRequired: true,
      policy: { reviewRisk: 0.5, denyRisk: 0.8, minConfidence: 0.6 },
    }),
    { encoding: 'utf8', mode: 0o600 },
  );
}
