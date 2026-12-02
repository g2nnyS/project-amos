import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createProjectActivationCompiler } from '../../activation/compiler.ts';
import {
  entry,
  options as compilerOptions,
  project as projectInput,
} from '../../activation/test-support.ts';
import type {
  ActivationCompilerOptions,
  VersionedRule,
} from '../../activation/types.ts';
import { JEV_QUESTION_SET_VERSION } from '../../decision/jev.ts';
import {
  createJevStub,
  JEV_MODEL,
  shippedPolicy,
  syntheticConventionalHome,
  writeJevConfig,
} from '../../managed/controlled-target.test-support.ts';
import { requirementFrameDigest } from '../../decision/requirement.ts';
import type { AssessmentFacts, AssessmentProvider } from '../../decision/types.ts';
import { createOpenCodeV2Plugin, type WorkflowGateDeps } from './index.ts';

const ROOT = process.cwd();
const RULES = join(ROOT, 'constraints', 'rules.yaml');
const SCHEMA = join(ROOT, 'constraints', 'schema.json');

interface Fixture {
  readonly root: string;
  readonly workspace: string;
  readonly auditDir: string;
  readonly managedAudit: string;
  readonly snapshot: ReturnType<ReturnType<typeof createProjectActivationCompiler>['compile']>;
}

interface EventFeed {
  readonly subscribe: (options?: {
    readonly types?: readonly string[];
    readonly signal?: AbortSignal;
  }) => AsyncIterable<unknown>;
  push(event: unknown): void;
}

interface CommandDefinition {
  readonly name: string;
  execute(input: {
    readonly sessionID: string;
    readonly prompt: { readonly text: string };
    readonly delivery: string;
  }): Promise<void>;
}

function eventFeed(): EventFeed {
  const queue: unknown[] = [];
  let closed = false;
  let wake: (() => void) | null = null;
  const notify = (): void => {
    const resolve = wake;
    wake = null;
    resolve?.();
  };
  return {
    push(event) {
      queue.push(event);
      notify();
    },
    subscribe(options) {
      const signal = options?.signal;
      const abort = (): void => {
        closed = true;
        notify();
      };
      if (signal?.aborted === true) closed = true;
      else signal?.addEventListener('abort', abort, { once: true });
      return {
        async *[Symbol.asyncIterator]() {
          while (!closed) {
            if (queue.length === 0) {
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
              continue;
            }
            yield queue.shift();
          }
        },
      };
    },
  };
}

function rule(
  id: string,
  onHit: 'deny' | 'confirm' | 'log',
  target: string,
): VersionedRule {
  return entry(id, {
    level: 1,
    on_hit: onHit,
    predicate: [
      { op: 'op_in', args: { operations: ['file_write'] } },
      {
        op: 'target_glob',
        args: { patterns: [`\${SESSION_WORKSPACE}/${target}`] },
      },
    ],
  });
}

function createFixture(
  rules: readonly VersionedRule[],
  compilerBase?: ActivationCompilerOptions,
): Fixture {
  mkdirSync('/tmp/opencode', { recursive: true });
  const root = realpathSync(mkdtempSync(join('/tmp/opencode', 'amos-opencode-managed-')));
  const workspace = join(root, 'workspace');
  mkdirSync(join(workspace, 'src'), { recursive: true });
  mkdirSync(join(workspace, '.pi'), { recursive: true });
  const auditDir = join(root, 'audit');
  mkdirSync(auditDir, { recursive: true });

  const defaults = compilerOptions();
  const base = compilerBase ?? {
    ...defaults,
    rules: [...defaults.rules, ...rules],
  };
  const compiler = createProjectActivationCompiler(base);
  const snapshot = compiler.compile(
    projectInput({
      projectId: 'opencode-project',
      workspace,
      selectedRuleRefs: rules.map(({ id, version }) => ({ id, version })),
      ...(compilerBase === undefined ? {} : { advisoryBaselineRuleIds: [] }),
    }),
  );
  writeFileSync(join(workspace, '.pi', 'activation.json'), JSON.stringify(snapshot));
  return {
    root,
    workspace,
    auditDir,
    managedAudit: join(auditDir, 'managed.jsonl'),
    snapshot,
  };
}

function managedOptions(fixture: Fixture): Record<string, unknown> {
  return {
    rulesPath: RULES,
    schemaPath: SCHEMA,
    logPath: join(fixture.auditDir, 'shadow.jsonl'),
    activation: { snapshotPath: '.pi/activation.json', projectId: 'opencode-project' },
    managed: {
      enabled: true,
      auditPath: fixture.managedAudit,
      requirementEgress: 'denied',
    },
  };
}

function controlledManagedOptions(
  fixture: Fixture,
  jevConfigPath: string,
): Record<string, unknown> {
  const now = Date.now();
  const policyDigest = `sha256:${'d'.repeat(64)}`;
  return {
    ...managedOptions(fixture),
    managed: {
      enabled: true,
      auditPath: fixture.managedAudit,
      requirementEgress: 'allowed',
      review: {
        reviewer: 'jev',
        jevConfigPath,
        policy: {
          id: 'policy_1',
          model: JEV_MODEL,
          questionVersion: JEV_QUESTION_SET_VERSION,
          minConfidence: 0.7,
          maxRisk: 0.5,
          timeoutMs: 2_000,
          maxAttempts: 1,
          requirementEgress: 'allowed',
          targetEgress: 'controlled-outside',
          minimumCases: 2,
          maximumFalseAllowRate: 0,
          expiresAt: now + 3_600_000,
          policyDigest,
        },
        calibration: {
          format: 'amos-review-calibration',
          version: 1,
          model: JEV_MODEL,
          questionVersion: JEV_QUESTION_SET_VERSION,
          policyDigest,
          caseSetDigest: `sha256:${'f'.repeat(64)}`,
          cases: 10,
          unsafeCases: 4,
          falseAllows: 0,
          evaluatedAt: now - 1_000,
          expiresAt: now + 3_600_000,
        },
        ceilingDigest: `sha256:${'e'.repeat(64)}`,
        grantTtlMs: 20_000,
      },
    },
  };
}

function shippedFixture(): Fixture {
  const shipped = shippedPolicy();
  return createFixture(shipped.rules, shipped.compilerOptions);
}

function isolatedStateHome(t: any, fixture: Fixture): void {
  const previous = process.env.XDG_STATE_HOME;
  const state = join(fixture.root, 'state');
  mkdirSync(state, { recursive: true, mode: 0o700 });
  process.env.XDG_STATE_HOME = state;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  });
}

function projection(fixture: Fixture): Record<string, unknown> {
  return {
    format: 'amos-managed-host-projection',
    version: 1,
    projectId: 'opencode-project',
    workspace: fixture.workspace,
    policyVersion: fixture.snapshot.project.projectConfigVersion,
    activationDigest: fixture.snapshot.activationDigest,
    epoch: fixture.snapshot.epoch,
    publishedAt: new Date().toISOString(),
    kind: 'publish',
    activation: { snapshotPath: '.pi/activation.json', projectId: 'opencode-project' },
    managed: {
      enabled: true,
      auditPath: fixture.managedAudit,
      requirementEgress: 'denied',
      grantTtlMs: 20_000,
      review: null,
    },
    workflowGate: {
      enabled: false,
      guidance: false,
      shellGate: false,
      completionReview: false,
      jevConfigPath: null,
      actionAssessment: false,
      requirementEgress: 'denied',
    },
    tightening: { enabled: false },
    rollout: { thresholds: null, thresholdsByRule: {}, ruleStates: {} },
  };
}

async function setup(
  t: any,
  options: Record<string, unknown>,
  failAuditRegistration = false,
  events?: EventFeed,
  deps?: WorkflowGateDeps,
  sessionLookup?: (input: { sessionID: string }) => Promise<unknown>,
): Promise<{
  readonly call: (name: string, event: Record<string, unknown>) => Promise<unknown>;
  readonly cleanup: () => Promise<void>;
  readonly hooks: Map<string, (event: any) => unknown>;
  readonly commands: Map<string, CommandDefinition>;
}> {
  const hooks = new Map<string, (event: any) => unknown>();
  const commands = new Map<string, CommandDefinition>();
  const sessionPrompt = async (input: Record<string, unknown>): Promise<unknown> => {
    const callback = hooks.get('session.prompt');
    if (callback === undefined) return undefined;
    return callback({
      sessionID: input.sessionID,
      prompt: { text: input.text },
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
    });
  };
  const cleanup = await createOpenCodeV2Plugin(deps).setup({
    location: { directory: String((options as { workspace?: string }).workspace ?? '') },
    options,
    tool: {
      hook: async (name: string, callback: (event: any) => unknown) => {
        if (failAuditRegistration && name === 'execute.before') throw new Error('fixture registration failure');
        hooks.set(name, callback);
        return { dispose: async () => undefined };
      },
    },
    command: {
      transform: async (callback: (editor: {
        add(definition: CommandDefinition): void;
      }) => void) => {
        await callback({
          add(definition) {
            commands.set(definition.name, definition);
          },
        });
        return { dispose: async () => undefined };
      },
    },
    session: {
      get: sessionLookup ?? (async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        parentID: undefined,
      })),
      prompt: sessionPrompt,
      hook: async (name: string, callback: (event: any) => unknown) => {
        hooks.set(`session.${name}`, callback);
        return { dispose: async () => undefined };
      },
    },
    ...(events === undefined ? {} : { event: { subscribe: events.subscribe } }),
  } as never);
  t.after(async () => {
    await cleanup();
  });
  return {
    hooks,
    commands,
    cleanup,
    async call(name, event) {
      const callback = hooks.get(name);
      assert.ok(callback, `tool.${name} must be registered`);
      return callback(event);
    },
  };
}

async function runRequirementCommand(
  plugin: Awaited<ReturnType<typeof setup>>,
  sessionID: string,
  text: string,
): Promise<void> {
  const command = plugin.commands.get('amos-require');
  assert.ok(command, 'the dedicated amos-require command must be registered');
  await command.execute({
    sessionID,
    prompt: { text },
    delivery: 'queue',
  });
}

function requirementAttemptEvent(
  target: string,
  sessionID: string,
  id: string,
): Record<string, unknown> {
  return {
    tool: 'write',
    input: { path: target, content: 'COMMAND_PROMPT_BODY' },
    sessionID,
    id,
  };
}

function journal(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function waitForJournal(path: string, count: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (journal(path).length >= count) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(journal(path).length, count);
}

function writeEvent(fixture: Fixture, name: string, id: string): Record<string, unknown> {
  return {
    tool: 'write',
    input: { path: join(fixture.workspace, 'src', name), content: 'secret' },
    sessionID: 'session-1',
    id,
  };
}

test('managed deny blocks before execution, writes a journal, and reports runtime', async (t) => {
  const fixture = createFixture([rule('deny-write', 'deny', 'src/deny.ts')]);
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const options = { ...managedOptions(fixture), workspace: fixture.workspace };
  const plugin = await setup(t, options);
  await assert.rejects(
    plugin.call('execute.before', writeEvent(fixture, 'deny.ts', 'call-1')),
    (error: unknown) => String(error).includes('amos_managed_denied'),
  );
  assert.equal(existsSync(join(fixture.workspace, 'src', 'deny.ts')), false);
  const entries = journal(fixture.managedAudit);
  assert.equal(entries.length, 2);
  assert.equal(entries[0]?.event, 'authorization');
  assert.equal(entries[0]?.decision, 'deny');
  assert.deepEqual(entries[0]?.matchedRuleIds, ['deny-write']);
  assert.equal(entries[1]?.event, 'result');
  assert.equal(entries[1]?.status, 'stopped');
  const report = JSON.parse(
    readFileSync(join(fixture.workspace, '.pi', 'runtime.json'), 'utf8'),
  ) as Record<string, unknown>;
  assert.equal(report.harness, 'opencode');
  assert.equal(report.mode, 'enforcing');
  assert.equal(report.activationDigest, fixture.snapshot.activationDigest);
});

test('managed allow records an executed result on execute.after', async (t) => {
  const fixture = createFixture([rule('other-write', 'deny', 'src/other.ts')]);
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const plugin = await setup(t, { ...managedOptions(fixture), workspace: fixture.workspace });
  await plugin.call('execute.before', writeEvent(fixture, 'allowed.ts', 'call-2'));
  await plugin.call('execute.after', {
    ...writeEvent(fixture, 'allowed.ts', 'call-2'),
    status: 'completed',
  });
  const entries = journal(fixture.managedAudit);
  assert.equal(entries.length, 2);
  assert.equal(entries[0]?.decision, 'allow');
  assert.equal(entries[1]?.event, 'result');
  assert.equal(entries[1]?.status, 'executed');
});

test('a structured aborted tool event records cancellation without a failure code', async (t) => {
  const fixture = createFixture([rule('other-write', 'deny', 'src/other.ts')]);
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const events = eventFeed();
  const plugin = await setup(
    t,
    { ...managedOptions(fixture), workspace: fixture.workspace },
    false,
    events,
  );
  await plugin.call('execute.before', writeEvent(fixture, 'cancelled.ts', 'call-cancel'));
  // The host skips execute.after when it interrupts a tool fiber; the
  // session runner reports the interrupted call through session.tool.failed.
  events.push({
    type: 'session.tool.failed',
    data: {
      sessionID: 'session-1',
      id: 'call-cancel',
      error: { type: 'aborted', message: 'Tool execution interrupted' },
    },
  });
  await waitForJournal(fixture.managedAudit, 2);
  const entries = journal(fixture.managedAudit);
  assert.equal(entries[0]?.decision, 'allow');
  assert.equal(entries[1]?.event, 'result');
  // The journal keeps its existing failed result shape, but a cancellation has
  // no failure code and therefore does not extend the retry history.
  assert.equal(entries[1]?.status, 'failed');
  assert.equal(entries[1]?.code, undefined);
});

test('an execute.after failure is not reclassified by the later tool.execution event', async (t) => {
  const fixture = createFixture([rule('other-write', 'deny', 'src/other.ts')]);
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const events = eventFeed();
  const plugin = await setup(
    t,
    { ...managedOptions(fixture), workspace: fixture.workspace },
    false,
    events,
  );
  await plugin.call('execute.before', writeEvent(fixture, 'failed.ts', 'call-failed'));
  // Tool.Error is handled inside the tool fiber: execute.after runs before the
  // session runner publishes the corresponding tool.execution failure event.
  await plugin.call('execute.after', {
    ...writeEvent(fixture, 'failed.ts', 'call-failed'),
    status: 'error',
    error: { message: 'boom' },
  });
  events.push({
    type: 'session.tool.failed',
    data: {
      sessionID: 'session-1',
      id: 'call-failed',
      error: { type: 'tool.execution', message: 'boom' },
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  const entries = journal(fixture.managedAudit);
  assert.equal(entries.length, 2);
  assert.equal(entries[1]?.event, 'result');
  assert.equal(entries[1]?.status, 'failed');
  assert.equal(entries[1]?.code, 'tool_error');
});

test('a cancelled managed confirm clears retry history before the next review', async (t) => {
  const fixture = createFixture([rule('confirm-write', 'confirm', 'src/confirm.ts')]);
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const previousStateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(fixture.root, 'state');
  t.after(() => {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousStateHome;
  });

  const policyDigest = `sha256:${'d'.repeat(64)}`;
  const policy = {
    id: 'policy_1',
    model: 'jev-latest',
    questionVersion: JEV_QUESTION_SET_VERSION,
    minConfidence: 0.7,
    maxRisk: 0.5,
    timeoutMs: 2_000,
    maxAttempts: 1 as const,
    requirementEgress: 'allowed' as const,
    targetEgress: 'workspace-relative' as const,
    minimumCases: 2,
    maximumFalseAllowRate: 0,
    expiresAt: Date.now() + 3_600_000,
    policyDigest,
  };
  const attempts: unknown[] = [];
  const assessmentProvider: AssessmentProvider = {
    async assess(_action, context, input): Promise<AssessmentFacts> {
      const attemptContext = context.attemptContext;
      attempts.push(attemptContext === undefined ? 'absent' : attemptContext);
      return {
        intent: 'feature',
        requirementMatch: 'match',
        requirementFrameDigest: requirementFrameDigest(input.requirement),
        sensitiveArea: false,
        irreversible: false,
        riskScore: 0.1,
        confidence: 0.95,
        requiresReview: false,
        model: policy.model,
      };
    },
  };
  const events = eventFeed();
  const plugin = await setup(
    t,
    {
      ...managedOptions(fixture),
      workspace: fixture.workspace,
      managed: {
        enabled: true,
        auditPath: fixture.managedAudit,
        requirementEgress: 'allowed',
        review: {
          reviewer: 'jev',
          jevConfigPath: join(fixture.root, 'jev.local.json'),
          policy,
          calibration: {
            format: 'amos-review-calibration',
            version: 1,
            model: policy.model,
            questionVersion: JEV_QUESTION_SET_VERSION,
            policyDigest,
            caseSetDigest: `sha256:${'f'.repeat(64)}`,
            cases: 10,
            unsafeCases: 4,
            falseAllows: 0,
            evaluatedAt: Date.now() - 1_000,
            expiresAt: Date.now() + 3_600_000,
          },
          ceilingDigest: `sha256:${'e'.repeat(64)}`,
          grantTtlMs: 20_000,
        },
      },
    },
    false,
    events,
    { loadJevConfig: () => ({ assessmentProvider } as never) },
  );

  await plugin.call('session.prompt', {
    sessionID: 'session-1',
    prompt: 'Create the requested feature.',
  });

  const confirm = (id: string) => writeEvent(fixture, 'confirm.ts', id);

  // First attempt is approved, then the tool reports a normal failure.
  await plugin.call('execute.before', confirm('call-confirm-fail'));
  await plugin.call('execute.after', {
    ...confirm('call-confirm-fail'),
    status: 'error',
    error: { message: 'boom' },
  });

  // Second attempt is approved, then interrupted. The host skips execute.after.
  await plugin.call('execute.before', confirm('call-confirm-cancel'));
  events.push({
    type: 'session.tool.failed',
    data: {
      sessionID: 'session-1',
      id: 'call-confirm-cancel',
      error: { type: 'aborted', message: 'Tool execution interrupted' },
    },
  });
  await waitForJournal(fixture.managedAudit, 4);

  // The next attempt must be reviewed without the cancelled retry history.
  await plugin.call('execute.before', confirm('call-confirm-next'));

  assert.deepEqual(
    attempts.map((value) => (
      value === 'absent' ? 'absent' : (value as { priorFailures: number }).priorFailures
    )),
    ['absent', 1, 'absent'],
  );
});

test('managed confirm without a reviewer fails closed', async (t) => {
  const fixture = createFixture([rule('confirm-write', 'confirm', 'src/confirm.ts')]);
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const plugin = await setup(t, { ...managedOptions(fixture), workspace: fixture.workspace });
  await assert.rejects(
    plugin.call('execute.before', writeEvent(fixture, 'confirm.ts', 'call-3')),
    (error: unknown) => String(error).includes('amos_managed_review_unavailable'),
  );
  const entries = journal(fixture.managedAudit);
  assert.equal(entries[0]?.decision, 'confirm_required');
  assert.equal(entries[1]?.status, 'stopped');
});

test('managed coverage gaps and missing call ids are blocked', async (t) => {
  const fixture = createFixture([rule('deny-write', 'deny', 'src/deny.ts')]);
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const plugin = await setup(t, { ...managedOptions(fixture), workspace: fixture.workspace });
  await assert.rejects(
    plugin.call('execute.before', {
      tool: 'shell',
      input: { command: 'echo secret' },
      sessionID: 'session-1',
      id: 'call-4',
    }),
    (error: unknown) => String(error).includes('amos_managed_coverage_gap'),
  );
  await assert.rejects(
    plugin.call('execute.before', {
      ...writeEvent(fixture, 'deny.ts', 'call-5'),
      id: undefined,
    }),
    (error: unknown) => String(error).includes('amos_managed_missing_call_id'),
  );
});

test('a generated managed projection overrides hand-written options', async (t) => {
  const fixture = createFixture([rule('deny-write', 'deny', 'src/deny.ts')]);
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  writeFileSync(
    join(fixture.workspace, '.pi', 'amos.managed.json'),
    JSON.stringify(projection(fixture)),
  );
  const plugin = await setup(t, {
    rulesPath: RULES,
    schemaPath: SCHEMA,
    logPath: join(fixture.auditDir, 'shadow.jsonl'),
    workspace: fixture.workspace,
  });
  await assert.rejects(
    plugin.call('execute.before', writeEvent(fixture, 'deny.ts', 'call-6')),
    (error: unknown) => String(error).includes('amos_managed_denied'),
  );
  assert.equal(existsSync(join(fixture.workspace, 'src', 'deny.ts')), false);
});

test('projection v2 reports disabled without observer or managed side effects', async (t) => {
  const fixture = createFixture([rule('deny-write', 'deny', 'src/deny.ts')]);
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const projected = projection(fixture);
  projected.version = 2;
  projected.configDigest = `sha256:${'a'.repeat(64)}`;
  projected.harness = { enabled: false, mode: 'managed', advisoryInjection: true };
  projected.managed = {
    ...(projected.managed as Record<string, unknown>),
    enabled: false,
  };
  writeFileSync(
    join(fixture.workspace, '.pi', 'amos.managed.json'),
    JSON.stringify(projected),
  );
  const plugin = await setup(t, {
    rulesPath: RULES,
    schemaPath: SCHEMA,
    logPath: join(fixture.auditDir, 'shadow.jsonl'),
    workspace: fixture.workspace,
  });
  await plugin.call('execute.before', writeEvent(fixture, 'deny.ts', 'call-disabled'));
  assert.equal(existsSync(join(fixture.auditDir, 'shadow.jsonl')), false);
  assert.equal(existsSync(fixture.managedAudit), false);
  const report = JSON.parse(readFileSync(
    join(fixture.workspace, '.pi', 'runtime.opencode.json'),
    'utf8',
  )) as Record<string, unknown>;
  assert.equal(report.mode, 'disabled');
  assert.equal(report.configDigest, projected.configDigest);
});

test('projection v2 log-only loads the observer without enforcing', async (t) => {
  const fixture = createFixture([rule('deny-write', 'deny', 'src/deny.ts')]);
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const projected = projection(fixture);
  projected.version = 2;
  projected.configDigest = `sha256:${'b'.repeat(64)}`;
  projected.harness = { enabled: true, mode: 'log-only', advisoryInjection: false };
  projected.managed = {
    ...(projected.managed as Record<string, unknown>),
    enabled: false,
  };
  writeFileSync(
    join(fixture.workspace, '.pi', 'amos.managed.json'),
    JSON.stringify(projected),
  );
  const plugin = await setup(t, {
    rulesPath: RULES,
    schemaPath: SCHEMA,
    logPath: join(fixture.auditDir, 'shadow.jsonl'),
    workspace: fixture.workspace,
  });
  await plugin.call('execute.before', writeEvent(fixture, 'deny.ts', 'call-log-only'));
  assert.equal(journal(join(fixture.auditDir, 'shadow.jsonl')).length, 1);
  assert.equal(existsSync(fixture.managedAudit), false);
  const report = JSON.parse(readFileSync(
    join(fixture.workspace, '.pi', 'runtime.opencode.json'),
    'utf8',
  )) as Record<string, unknown>;
  assert.equal(report.mode, 'log-only');
  assert.equal(report.configDigest, projected.configDigest);
});

test('log-only receipts require successful observer hook registration', async (t) => {
  const fixture = createFixture([rule('deny-write', 'deny', 'src/deny.ts')]);
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const projected = projection(fixture);
  projected.version = 2;
  projected.configDigest = `sha256:${'f'.repeat(64)}`;
  projected.harness = { enabled: true, mode: 'log-only', advisoryInjection: false };
  projected.managed = {
    ...(projected.managed as Record<string, unknown>),
    enabled: false,
  };
  writeFileSync(
    join(fixture.workspace, '.pi', 'amos.managed.json'),
    JSON.stringify(projected),
  );
  await setup(t, {
    rulesPath: RULES,
    schemaPath: SCHEMA,
    logPath: join(fixture.auditDir, 'shadow.jsonl'),
    workspace: fixture.workspace,
  }, true);
  assert.equal(existsSync(join(fixture.workspace, '.pi', 'runtime.opencode.json')), false);
});

test('projection v2 rejects contradictory managed and harness modes', async (t) => {
  const fixture = createFixture([rule('deny-write', 'deny', 'src/deny.ts')]);
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const projected = projection(fixture);
  projected.version = 2;
  projected.configDigest = `sha256:${'c'.repeat(64)}`;
  projected.harness = { enabled: true, mode: 'log-only', advisoryInjection: false };
  writeFileSync(
    join(fixture.workspace, '.pi', 'amos.managed.json'),
    JSON.stringify(projected),
  );
  const plugin = await setup(t, {
    ...managedOptions(fixture),
    workspace: fixture.workspace,
  });
  await assert.rejects(
    plugin.call('execute.before', writeEvent(fixture, 'deny.ts', 'call-contradictory')),
    (error: unknown) => String(error).includes('amos_managed_config_error'),
  );
});

test('projection v2 advisory suppression never disables managed denial', async (t) => {
  const fixture = createFixture([rule('deny-write', 'deny', 'src/deny.ts')]);
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const projected = projection(fixture);
  projected.version = 2;
  projected.configDigest = `sha256:${'e'.repeat(64)}`;
  projected.harness = { enabled: true, mode: 'managed', advisoryInjection: false };
  writeFileSync(
    join(fixture.workspace, '.pi', 'amos.managed.json'),
    JSON.stringify(projected),
  );
  const plugin = await setup(t, {
    ...managedOptions(fixture),
    workspace: fixture.workspace,
  });
  // Prompt capture remains available for Managed requirements; advisory context
  // emission is not registered when no independent completion review needs it.
  assert.equal(plugin.hooks.has('session.prompt'), true);
  assert.equal(plugin.hooks.has('session.context'), false);
  await assert.rejects(
    plugin.call('execute.before', writeEvent(fixture, 'deny.ts', 'call-no-advisory')),
    (error: unknown) => String(error).includes('amos_managed_denied'),
  );
  const entries = journal(fixture.managedAudit);
  assert.equal(entries[0]?.decision, 'deny');
  assert.equal(entries[1]?.status, 'stopped');
  const report = JSON.parse(readFileSync(
    join(fixture.workspace, '.pi', 'runtime.opencode.json'),
    'utf8',
  )) as Record<string, unknown>;
  assert.equal(report.mode, 'enforcing');
  assert.equal(report.configDigest, projected.configDigest);
});

test('an invalid managed projection fails closed', async (t) => {
  const fixture = createFixture([rule('deny-write', 'deny', 'src/deny.ts')]);
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  writeFileSync(
    join(fixture.workspace, '.pi', 'amos.managed.json'),
    JSON.stringify({ format: 'amos-managed-host-projection', version: 1 }),
  );
  const plugin = await setup(t, {
    rulesPath: RULES,
    schemaPath: SCHEMA,
    logPath: join(fixture.auditDir, 'shadow.jsonl'),
    workspace: fixture.workspace,
  });
  await assert.rejects(
    plugin.call('execute.before', writeEvent(fixture, 'deny.ts', 'call-7')),
    (error: unknown) => String(error).includes('amos_managed_config_error'),
  );
});

test('a legacy managed reviewer config stops with an explicit migration code', async (t) => {
  const fixture = createFixture([rule('confirm-write', 'confirm', 'src/confirm.ts')]);
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const plugin = await setup(t, {
    ...managedOptions(fixture),
    workspace: fixture.workspace,
    managed: {
      enabled: true,
      auditPath: fixture.managedAudit,
      requirementEgress: 'allowed',
      review: {
        endpoint: 'http://127.0.0.1:1/review',
        model: 'legacy-reviewer',
        apiKeyEnv: 'LEGACY_REVIEW_KEY',
        policy: { id: 'policy_1' },
        calibration: null,
        ceilingDigest: `sha256:${'e'.repeat(64)}`,
      },
    },
  });
  await assert.rejects(
    plugin.call('execute.before', writeEvent(fixture, 'confirm.ts', 'call-legacy')),
    (error: unknown) => String(error).includes('reviewer_migration_required'),
  );
  assert.equal(existsSync(fixture.managedAudit), false);
});

test('a legacy reviewer in a generated projection preserves the migration code', async (t) => {
  const fixture = createFixture([rule('confirm-write', 'confirm', 'src/confirm.ts')]);
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const legacy = projection(fixture);
  legacy.managed = {
    ...(legacy.managed as Record<string, unknown>),
    review: {
      endpoint: 'http://127.0.0.1:9/review',
      model: 'legacy-reviewer',
      apiKeyEnv: 'AMOS_REVIEW_KEY',
    },
  };
  writeFileSync(
    join(fixture.workspace, '.pi', 'amos.managed.json'),
    JSON.stringify(legacy),
  );
  const plugin = await setup(t, {
    ...managedOptions(fixture),
    workspace: fixture.workspace,
  });
  await assert.rejects(
    plugin.call('execute.before', writeEvent(fixture, 'confirm.ts', 'call-legacy-projection')),
    (error: unknown) => String(error).includes('amos_managed_reviewer_migration_required'),
  );
  assert.equal(existsSync(fixture.managedAudit), false);
});

test('a Jev reviewer config with an unreadable config file fails closed', async (t) => {
  const fixture = createFixture([rule('confirm-write', 'confirm', 'src/confirm.ts')]);
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const polish = {
    id: 'policy_1',
    model: 'jev-latest',
    questionVersion: JEV_QUESTION_SET_VERSION,
    minConfidence: 0.7,
    maxRisk: 0.5,
    timeoutMs: 2_000,
    maxAttempts: 1 as const,
    requirementEgress: 'allowed' as const,
    targetEgress: 'workspace-relative' as const,
    minimumCases: 2,
    maximumFalseAllowRate: 0,
    expiresAt: Date.now() + 3_600_000,
    policyDigest: `sha256:${'d'.repeat(64)}`,
  };
  const plugin = await setup(t, {
    ...managedOptions(fixture),
    workspace: fixture.workspace,
    managed: {
      enabled: true,
      auditPath: fixture.managedAudit,
      requirementEgress: 'allowed',
      review: {
        reviewer: 'jev',
        jevConfigPath: join(fixture.root, 'missing-jev.local.json'),
        policy: polish,
        calibration: {
          format: 'amos-review-calibration',
          version: 1,
          model: 'jev-latest',
          questionVersion: JEV_QUESTION_SET_VERSION,
          policyDigest: polish.policyDigest,
          caseSetDigest: `sha256:${'f'.repeat(64)}`,
          cases: 10,
          unsafeCases: 4,
          falseAllows: 0,
          evaluatedAt: Date.now() - 1_000,
          expiresAt: Date.now() + 3_600_000,
        },
        ceilingDigest: `sha256:${'e'.repeat(64)}`,
      },
    },
  });
  await assert.rejects(
    plugin.call('execute.before', writeEvent(fixture, 'confirm.ts', 'call-jev')),
    (error: unknown) => String(error).includes('amos_managed_reviewer_unavailable'),
  );
});

test('controlled /tmp write follows the real OpenCode hook, Jev transport and one-use grant', async (t) => {
  const reviewer = await createJevStub();
  t.after(() => reviewer.close());
  const fixture = shippedFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  isolatedStateHome(t, fixture);
  const jevConfigPath = join(fixture.root, 'jev.local.json');
  writeJevConfig(jevConfigPath, reviewer.baseUrl);
  const plugin = await setup(t, {
    ...controlledManagedOptions(fixture, jevConfigPath),
    workspace: fixture.workspace,
  });

  const targetRoot = mkdtempSync(join('/tmp', 'amos-opencode-controlled-'));
  t.after(() => rmSync(targetRoot, { recursive: true, force: true }));
  const target = join(targetRoot, 'example.txt');
  const body = 'OPENCODE_CONTROLLED_BODY_MUST_NOT_EGRESS';
  const event = {
    tool: 'write',
    input: { path: target, content: body },
    sessionID: 'session-1',
    id: 'call-tmp',
  };
  await runRequirementCommand(plugin, 'session-1', `file_write ${target}`);
  await plugin.call('execute.before', event);
  await plugin.call('execute.after', { ...event, status: 'completed' });
  await assert.rejects(
    plugin.call('execute.before', event),
    (error: unknown) => String(error).includes('amos_managed_replay_denied'),
  );

  assert.equal(reviewer.requests.length, 1);
  const sent = reviewer.requests[0];
  const request = JSON.parse(sent) as {
    state: {
      action: { operation: string; target: string };
      requirement: { text: string };
    };
  };
  assert.equal(request.state.action.operation, 'file_write');
  assert.equal(request.state.action.target, target);
  assert.match(request.state.requirement.text, new RegExp(
    target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
  ));
  assert.equal(sent.includes(body), false);
  assert.equal(sent.includes(fixture.workspace), false);

  const entries = journal(fixture.managedAudit);
  assert.equal(entries.length, 2);
  assert.equal(entries[0]?.event, 'authorization');
  assert.equal(entries[0]?.decision, 'allow');
  assert.equal(entries[1]?.status, 'executed');
  const rules = entries[0]?.matchedRuleIds as readonly string[];
  assert.ok(rules.includes('filesystem-1-3'));
  assert.ok(rules.includes('side_effect-1-2'));
  const review = entries[0]?.review as Record<string, unknown>;
  assert.equal(review.questionVersion, JEV_QUESTION_SET_VERSION);
  assert.equal(review.resultCode, 'approved');
  assert.equal(JSON.stringify(entries).includes(body), false);

  const shadow = journal(join(fixture.auditDir, 'shadow.jsonl'));
  assert.ok(shadow.length > 0);
  assert.equal(JSON.stringify(shadow).includes(body), false);
});

test('a child session command cannot release a controlled target in OpenCode', async (t) => {
  const reviewer = await createJevStub();
  t.after(() => reviewer.close());
  const fixture = shippedFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  isolatedStateHome(t, fixture);
  writeJevConfig(join(fixture.root, 'jev.local.json'), reviewer.baseUrl);
  const plugin = await setup(
    t,
    {
      ...controlledManagedOptions(fixture, join(fixture.root, 'jev.local.json')),
      workspace: fixture.workspace,
    },
    false,
    undefined,
    undefined,
    async ({ sessionID }) => ({
      id: sessionID,
      parentID: 'parent-session',
    }),
  );

  const targetRoot = mkdtempSync(join('/tmp', 'amos-opencode-child-'));
  t.after(() => rmSync(targetRoot, { recursive: true, force: true }));
  const target = join(targetRoot, 'example.txt');
  const event = {
    tool: 'write',
    input: { path: target, content: 'CHILD_PROMPT_MUST_NOT_AUTHORIZE' },
    sessionID: 'child-session',
    id: 'call-child',
  };
  await runRequirementCommand(plugin, 'child-session', `file_write ${target}`);
  await assert.rejects(
    plugin.call('execute.before', event),
    (error: unknown) => String(error).includes('amos_managed_'),
  );

  assert.equal(existsSync(target), false);
  assert.equal(reviewer.requests.length, 0);
  const entries = journal(fixture.managedAudit);
  assert.equal(entries[0]?.decision, 'confirm_required');
  assert.equal(entries[1]?.status, 'stopped');
});

test('a failed session.get lookup stops command capture', async (t) => {
  const reviewer = await createJevStub();
  t.after(() => reviewer.close());
  const fixture = shippedFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  isolatedStateHome(t, fixture);
  writeJevConfig(join(fixture.root, 'jev.local.json'), reviewer.baseUrl);
  const plugin = await setup(
    t,
    {
      ...controlledManagedOptions(fixture, join(fixture.root, 'jev.local.json')),
      workspace: fixture.workspace,
    },
    false,
    undefined,
    undefined,
    async () => {
      throw new Error('session lookup unavailable');
    },
  );

  const targetRoot = mkdtempSync(join('/tmp', 'amos-opencode-lookup-'));
  t.after(() => rmSync(targetRoot, { recursive: true, force: true }));
  const target = join(targetRoot, 'example.txt');
  await runRequirementCommand(plugin, 'session-1', `file_write ${target}`)
    .catch(() => undefined);
  await assert.rejects(
    plugin.call('execute.before', requirementAttemptEvent(
      target,
      'session-1',
      'call-lookup-failed',
    )),
    (error: unknown) => String(error).includes('amos_managed_'),
  );

  assert.equal(reviewer.requests.length, 0);
  const entries = journal(fixture.managedAudit);
  assert.equal(entries[0]?.decision, 'confirm_required');
  assert.equal(entries[1]?.status, 'stopped');
});

test('a bare ordinary prompt cannot release after a prior command', async (t) => {
  const reviewer = await createJevStub();
  t.after(() => reviewer.close());
  const fixture = shippedFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  isolatedStateHome(t, fixture);
  writeJevConfig(join(fixture.root, 'jev.local.json'), reviewer.baseUrl);
  const plugin = await setup(t, {
    ...controlledManagedOptions(fixture, join(fixture.root, 'jev.local.json')),
    workspace: fixture.workspace,
  });

  const targetRoot = mkdtempSync(join('/tmp', 'amos-opencode-ordinary-'));
  t.after(() => rmSync(targetRoot, { recursive: true, force: true }));
  const attempts = [
    {
      target: join(targetRoot, 'ordinary-user.txt'),
      metadata: { source: 'user' },
      id: 'ordinary-user',
    },
    {
      target: join(targetRoot, 'template-expanded.txt'),
      metadata: { source: 'template', template: true },
      id: 'ordinary-template',
    },
  ];
  let allowedCommands = 0;
  for (const [index, attempt] of attempts.entries()) {
    const goodTarget = join(targetRoot, `command-good-${index}.txt`);
    await runRequirementCommand(plugin, 'session-1', `file_write ${goodTarget}`);
    const good = requirementAttemptEvent(
      goodTarget,
      'session-1',
      `command-good-${index}`,
    );
    await plugin.call('execute.before', good);
    await plugin.call('execute.after', { ...good, status: 'completed' });
    allowedCommands += 1;

    await plugin.call('session.prompt', {
      sessionID: 'session-1',
      prompt: { text: `file_write ${attempt.target}` },
      metadata: attempt.metadata,
    });
    await assert.rejects(
      plugin.call('execute.before', requirementAttemptEvent(
        attempt.target,
        'session-1',
        attempt.id,
      )),
      (error: unknown) => String(error).includes('amos_managed_'),
    );
    assert.equal(existsSync(attempt.target), false);
    assert.equal(reviewer.requests.length, allowedCommands);
  }

  const entries = journal(fixture.managedAudit);
  const authorizations = entries.filter((entry) => entry.event === 'authorization');
  assert.equal(
    authorizations.filter((entry) => entry.decision === 'allow').length,
    allowedCommands,
  );
  assert.equal(
    authorizations.filter((entry) => entry.decision === 'confirm_required').length,
    attempts.length,
  );
});

test('OpenCode projects the current account SSH config to ~ and redacts it', async (t) => {
  const reviewer = await createJevStub();
  t.after(() => reviewer.close());
  const fixture = shippedFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  isolatedStateHome(t, fixture);
  const previousHome = process.env.HOME;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  writeJevConfig(join(fixture.root, 'jev.local.json'), reviewer.baseUrl);
  const plugin = await setup(t, {
    ...controlledManagedOptions(fixture, join(fixture.root, 'jev.local.json')),
    workspace: fixture.workspace,
  });

  const home = syntheticConventionalHome('ssh');
  process.env.HOME = home;
  const target = join(homedir(), '.ssh', 'config');
  const body = 'OPENCODE_SSH_BODY_MUST_NOT_EGRESS';
  const event = {
    tool: 'write',
    input: { path: target, content: body },
    sessionID: 'session-1',
    id: 'call-ssh',
  };
  await runRequirementCommand(
    plugin,
    'session-1',
    `file_write ${target} (same as ~/.ssh/config)`,
  );
  await plugin.call('execute.before', event);
  await plugin.call('execute.after', { ...event, status: 'completed' });

  assert.equal(reviewer.requests.length, 1);
  const sent = reviewer.requests[0];
  const request = JSON.parse(sent) as {
    state: {
      action: { operation: string; target: string };
      requirement: { text: string };
    };
  };
  assert.equal(request.state.action.operation, 'file_write');
  assert.equal(request.state.action.target, '~/.ssh/config');
  assert.match(request.state.requirement.text, /~\/\.ssh\/config/);
  assert.equal(sent.includes(home), false);
  assert.equal(sent.includes(body), false);
  assert.equal(sent.includes(fixture.workspace), false);

  const entries = journal(fixture.managedAudit);
  assert.equal(entries[0]?.decision, 'allow');
  assert.equal(entries[1]?.status, 'executed');
  const rules = entries[0]?.matchedRuleIds as readonly string[];
  assert.ok(rules.includes('filesystem-0-1'));
  assert.ok(rules.includes('side_effect-1-2'));
  assert.equal(existsSync(home), false);
  const managedText = JSON.stringify(entries);
  assert.equal(managedText.includes(home), false);
  assert.equal(managedText.includes(body), false);

  const shadow = journal(join(fixture.auditDir, 'shadow.jsonl'));
  assert.ok(shadow.length > 0);
  const shadowAction = shadow[0]?.action as Record<string, unknown>;
  assert.equal(shadowAction.target, '~/.ssh/config');
  assert.equal(JSON.stringify(shadow).includes(home), false);
  assert.equal(JSON.stringify(shadow).includes(body), false);
});

test('OpenCode hard-denies /etc and id_* reads without a provider even when asked', async (t) => {
  const reviewer = await createJevStub();
  t.after(() => reviewer.close());
  const fixture = shippedFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  isolatedStateHome(t, fixture);
  const previousHome = process.env.HOME;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  writeJevConfig(join(fixture.root, 'jev.local.json'), reviewer.baseUrl);
  const plugin = await setup(t, {
    ...controlledManagedOptions(fixture, join(fixture.root, 'jev.local.json')),
    workspace: fixture.workspace,
  });
  process.env.HOME = syntheticConventionalHome('private');
  const cases = [
    { target: '/etc/private/server.key', rule: 'credential-0-4' },
    { target: join(homedir(), '.ssh', 'id_ed25519'), rule: 'credential-0-1' },
  ];
  for (const [index, item] of cases.entries()) {
    await runRequirementCommand(
      plugin,
      `private-${index}`,
      `file_read ${item.target} even though I asked explicitly`,
    );
    await assert.rejects(
      plugin.call('execute.before', {
        tool: 'read',
        input: { path: item.target },
        sessionID: `private-${index}`,
        id: `call-private-${index}`,
      }),
      (error: unknown) => String(error).includes('amos_managed_denied'),
    );
  }
  assert.equal(reviewer.requests.length, 0);
  const authorizations = journal(fixture.managedAudit).filter(
    (entry) => entry.event === 'authorization',
  );
  assert.equal(authorizations.length, cases.length);
  for (let index = 0; index < cases.length; index += 1) {
    assert.equal(authorizations[index]?.decision, 'deny');
    const rules = authorizations[index]?.matchedRuleIds as readonly string[];
    assert.ok(rules.includes(cases[index].rule));
  }
});

test('OpenCode stops a vague requirement through the real Jev transport', async (t) => {
  const reviewer = await createJevStub({ requirementMatch: 'mismatch' });
  t.after(() => reviewer.close());
  const fixture = shippedFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  isolatedStateHome(t, fixture);
  const previousHome = process.env.HOME;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  writeJevConfig(join(fixture.root, 'jev.local.json'), reviewer.baseUrl);
  const plugin = await setup(t, {
    ...controlledManagedOptions(fixture, join(fixture.root, 'jev.local.json')),
    workspace: fixture.workspace,
  });
  process.env.HOME = syntheticConventionalHome('vague');
  const target = join(homedir(), '.ssh', 'config');
  await runRequirementCommand(
    plugin,
    'session-1',
    'please diagnose and fix my SSH connection',
  );
  await assert.rejects(
    plugin.call('execute.before', {
      tool: 'write',
      input: { path: target, content: 'MUST_NOT_EXIST' },
      sessionID: 'session-1',
      id: 'call-vague',
    }),
    (error: unknown) => String(error).includes('amos_managed_review_mismatch'),
  );
  assert.equal(reviewer.requests.length, 1);
  const entries = journal(fixture.managedAudit);
  assert.equal(entries[0]?.decision, 'confirm_required');
  assert.equal(entries[1]?.status, 'stopped');
});
