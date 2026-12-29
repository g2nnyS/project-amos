import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

import amosPiLogOnly from '../adapters/pi/index.ts';
import { readHostProjection } from '../adapters/shared/host-projection.ts';
import type { GlobalFallbackArtifact } from './global-fallback.ts';
import { createControlPlane } from './store.ts';
import {
  createTestClock,
  futureIso,
  human,
  makeCandidate,
  makeRule,
  readSchema,
} from './test-helpers.ts';

const GLOBAL_ID = 'global';

test('unregistered workspaces follow the published global settings through the fallback artifact', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'amos-global-fallback-'));
  const previousFallback = process.env.AMOS_GLOBAL_FALLBACK_PATH;
  t.after(() => {
    if (previousFallback === undefined) delete process.env.AMOS_GLOBAL_FALLBACK_PATH;
    else process.env.AMOS_GLOBAL_FALLBACK_PATH = previousFallback;
    rmSync(root, { recursive: true, force: true });
  });

  const auditDir = join(root, 'audit');
  mkdirSync(auditDir, { recursive: true });
  const clock = createTestClock();
  const cp = createControlPlane({
    databasePath: join(root, 'governance.sqlite'),
    rawSchema: readSchema(),
    managedAuditDir: auditDir,
    now: clock.now,
  });
  t.after(() => cp.close());

  const rule = makeRule('global-deny-write', {
    dimension: 'filesystem',
    level: 1,
    predicate: [
      { op: 'op_in', args: { operations: ['file_write'] } },
      {
        op: 'target_glob',
        args: { patterns: ['${SESSION_WORKSPACE}/src/deny.ts'] },
      },
    ],
    narrative: 'Global fallback denies this write.',
    on_hit: 'deny',
  });
  const proposal = cp.createProposal(
    GLOBAL_ID,
    {
      title: 'Publish global fallback rule',
      rationale: 'Exercise the global layer for unregistered workspaces.',
      baseVersion: 0,
      expiresAt: futureIso(clock),
      candidate: makeCandidate([rule]),
    },
    human(),
  );
  cp.decideProposal(
    proposal.id,
    { decision: 'approve', note: 'test approval', expectedDigest: proposal.digest },
    human(),
  );
  cp.updateGlobalConfig({ enabled: true, mode: 'managed', advisoryInjection: true }, human());

  const fallbackPath = join(root, 'global-fallback.json');
  assert.equal(existsSync(fallbackPath), true);
  const artifact = JSON.parse(
    readFileSync(fallbackPath, 'utf8'),
  ) as GlobalFallbackArtifact;
  assert.equal(artifact.format, 'amos-global-fallback');
  assert.equal(artifact.globalVersion, 1);
  assert.equal(artifact.runtime.harness.mode, 'managed');
  assert.equal(artifact.runtime.managed.enabled, true);

  process.env.AMOS_GLOBAL_FALLBACK_PATH = fallbackPath;
  const workspace = join(root, 'unregistered');
  mkdirSync(join(workspace, 'src'), { recursive: true });

  const loaded = readHostProjection(workspace);
  assert.equal(loaded.status, 'ready');
  const projection = loaded.status === 'ready' ? loaded.projection : null;
  assert.ok(projection);
  assert.equal(projection.harness.mode, 'managed');
  assert.equal(projection.managed.enabled, true);
  assert.match(projection.projectId, /^global-fallback-/);

  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const pi = {
    on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
      handlers.set(event, handler);
      return () => undefined;
    },
  } as unknown as ExtensionAPI;
  amosPiLogOnly(pi);
  const ctx = { cwd: workspace };
  handlers.get('session_start')?.({ type: 'session_start', reason: 'new' }, ctx);
  const result = await handlers.get('tool_call')?.(
    {
      type: 'tool_call',
      toolCallId: 'fallback-call-1',
      toolName: 'write',
      input: { path: join(workspace, 'src', 'deny.ts'), content: 'secret' },
    },
    ctx,
  ) as { block?: boolean; reason?: string } | undefined;
  assert.equal(result?.block, true);
  assert.equal(result?.reason, 'amos_managed_denied');
});

test('a local project projection still takes precedence over the global fallback', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'amos-global-fallback-local-'));
  const previousFallback = process.env.AMOS_GLOBAL_FALLBACK_PATH;
  t.after(() => {
    if (previousFallback === undefined) delete process.env.AMOS_GLOBAL_FALLBACK_PATH;
    else process.env.AMOS_GLOBAL_FALLBACK_PATH = previousFallback;
    rmSync(root, { recursive: true, force: true });
  });
  const workspace = join(root, 'workspace');
  mkdirSync(join(workspace, '.pi'), { recursive: true });
  writeFileSync(
    join(workspace, '.pi', 'amos.managed.json'),
    JSON.stringify({
      format: 'amos-managed-host-projection',
      version: 1,
      projectId: 'local-project',
      workspace,
      policyVersion: 'policy-v1',
      activationDigest: `sha256:${'b'.repeat(64)}`,
      epoch: 1,
      publishedAt: new Date().toISOString(),
      kind: 'publish',
      activation: { snapshotPath: '.pi/activation.json', projectId: 'local-project' },
      managed: {
        enabled: false,
        auditPath: join(root, 'audit.jsonl'),
        requirementEgress: 'denied',
        grantTtlMs: 20_000,
        review: null,
      },
      workflowGate: null,
      tightening: { enabled: false },
      rollout: {},
    }),
  );
  process.env.AMOS_GLOBAL_FALLBACK_PATH = join(root, 'missing-global-fallback.json');
  const loaded = readHostProjection(workspace);
  assert.equal(loaded.status, 'ready');
  if (loaded.status === 'ready') {
    assert.equal(loaded.projection.projectId, 'local-project');
  }
});
