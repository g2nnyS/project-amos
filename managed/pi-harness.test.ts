import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';

import {
  createAgentSession,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from '@earendil-works/pi-coding-agent';
import {
  createFauxCore,
  fauxAssistantMessage,
  fauxToolCall,
} from '@earendil-works/pi-ai';

import amosPiLogOnly from '../adapters/pi/index.ts';
import { loadActivationRuntime } from '../adapters/shared/activation-guidance.ts';
import { createProjectActivationCompiler } from '../activation/compiler.ts';
import {
  entry,
  options as compilerOptions,
  project as projectInput,
} from '../activation/test-support.ts';
import type {
  ActivationCompilerOptions,
  VersionedRule,
} from '../activation/types.ts';
import { JEV_QUESTION_SET_VERSION } from '../decision/jev.ts';
import {
  createRequirementRegistry,
  defaultRequirementRegistryPath,
} from '../decision/requirement-registry.ts';
import {
  createJevStub,
  createTemporaryHome,
  JEV_MODEL,
  shippedPolicy,
  syntheticConventionalHome,
} from './controlled-target.test-support.ts';

const ROOT = process.cwd();
const RULES = join(ROOT, 'constraints', 'rules.yaml');
const SCHEMA = join(ROOT, 'constraints', 'schema.json');
const ADAPTER = join(ROOT, 'dist', 'adapters', 'pi', 'index.js');
let projectSeq = 0;

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface Fixture {
  readonly root: string;
  readonly project: string;
  readonly projectId: string;
  readonly auditDir: string;
  readonly managedAudit: string;
  readonly faux: ReturnType<typeof createFauxCore>;
}

interface ManagedReviewConfig {
  readonly reviewer: 'jev';
  readonly jevConfigPath: string;
  readonly policy: Record<string, unknown>;
  readonly calibration: Record<string, unknown>;
  readonly ceilingDigest: string;
}

function digest(char: string): string {
  return `sha256:${char.repeat(64)}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function controlledTarget(name: string): string {
  const root = mkdtempSync(join('/tmp', 'amos-controlled-'));
  roots.push(root);
  return join(root, name);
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
  options: {
    readonly review?: Omit<ManagedReviewConfig, 'jevConfigPath'> | null;
    readonly rawReview?: unknown;
    readonly auditInsideWorkspace?: boolean;
    readonly malformedManaged?: boolean;
    readonly jevBaseUrl?: string;
    readonly compilerOptions?: ActivationCompilerOptions;
  } = {},
): Fixture {
  mkdirSync('/tmp/opencode', { recursive: true });
  const root = mkdtempSync(join('/tmp/opencode', 'amos-pi-harness-'));
  roots.push(root);
  const project = realpathSync(root);
  const projectId = `harness-project-${++projectSeq}`;
  const workspace = join(project, 'workspace');
  const stateDir = join(project, 'state');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  // Requirement state lives outside the workspace, as in production.
  process.env.XDG_STATE_HOME = stateDir;
  mkdirSync(join(workspace, 'src'), { recursive: true });
  mkdirSync(join(workspace, '.pi', 'extensions'), { recursive: true });
  const auditDir = join(project, 'audit');
  mkdirSync(auditDir, { recursive: true });
  const agentDir = join(project, 'agent');
  mkdirSync(agentDir, { recursive: true });

  const base = options.compilerOptions ?? compilerOptions();
  const compiler = createProjectActivationCompiler({
    ...base,
    ...(options.compilerOptions === undefined
      ? { rules: [...base.rules, ...rules] }
      : {}),
  });
  const snapshot = compiler.compile(
    projectInput({
      projectId,
      workspace,
      selectedRuleRefs: rules.map(({ id, version }) => ({ id, version })),
      ...(options.compilerOptions === undefined
        ? {}
        : { advisoryBaselineRuleIds: [] }),
    }),
  );
  writeFileSync(
    join(workspace, '.pi', 'activation.json'),
    JSON.stringify(snapshot),
    'utf8',
  );
  writeFileSync(
    join(workspace, '.pi', 'extensions', 'amos.js'),
    `export { default } from ${JSON.stringify(ADAPTER)};\n`,
    'utf8',
  );

  const jevConfigPath = join(project, 'jev.local.json');
  if (options.jevBaseUrl !== undefined) {
    writeFileSync(
      jevConfigPath,
      JSON.stringify({
        schema_version: 1,
        provider: 'typesafe',
        baseUrl: options.jevBaseUrl,
        apiKey: 'harness-test-key',
        defaultModel: JEV_MODEL,
        models: [JEV_MODEL],
        assessmentRequired: true,
        policy: { reviewRisk: 0.5, denyRisk: 0.8, minConfidence: 0.6 },
      }),
      { encoding: 'utf8', mode: 0o600 },
    );
  }
  const managedAudit = join(auditDir, 'managed.jsonl');
  const config: Record<string, unknown> = {
    mode: 'log-only',
    rulesPath: RULES,
    schemaPath: SCHEMA,
    logPath: join(auditDir, 'shadow.jsonl'),
    activation: { snapshotPath: '.pi/activation.json', projectId },
    managed: options.malformedManaged
      ? { enabled: 'yes', auditPath: 42 }
      : {
          enabled: true,
          auditPath: options.auditInsideWorkspace
            ? join(workspace, 'managed.jsonl')
            : managedAudit,
          requirementEgress: 'allowed',
          ...(options.rawReview !== undefined
            ? { review: options.rawReview }
            : options.review === undefined || options.review === null
              ? {}
              : { review: { ...options.review, jevConfigPath } }),
        },
  };
  writeFileSync(
    join(workspace, '.pi', 'amos.json'),
    JSON.stringify(config),
    'utf8',
  );

  return {
    root: project,
    projectId,
    project: workspace,
    auditDir,
    managedAudit,
    faux: createFauxCore({}),
  };
}

interface PromptOptions {
  readonly source?: 'interactive' | 'rpc' | 'extension';
  readonly expandPromptTemplates?: boolean;
}

async function createLiveSession(
  fixture: Fixture,
  sessionId?: string,
  tool: 'read' | 'write' = 'write',
): Promise<Awaited<ReturnType<typeof createAgentSession>>['session']> {
  const agentDir = join(fixture.root, 'agent');
  const model = fixture.faux.models[0];
  const settings = SettingsManager.create(fixture.project, agentDir);
  const created = await createAgentSession({
    cwd: fixture.project,
    agentDir,
    model,
    sessionManager: SessionManager.inMemory(
      fixture.project,
      sessionId === undefined ? undefined : { id: sessionId },
    ),
    settingsManager: settings,
    tools: [tool],
  });
  const session = created.session;
  session.agent.streamFunction = fixture.faux.streamSimple as never;
  const runtime = session.modelRuntime as unknown as {
    hasConfiguredAuth: () => boolean;
    checkAuth: () => Promise<unknown>;
    isUsingOAuth: () => boolean;
  };
  runtime.hasConfiguredAuth = () => true;
  runtime.checkAuth = async () => ({ type: 'api_key' });
  runtime.isUsingOAuth = () => false;
  return session;
}

async function runPrompt(
  fixture: Fixture,
  prompt: string,
  responses: readonly unknown[],
  tool: 'read' | 'write' = 'write',
  promptOptions?: PromptOptions,
  sessionId?: string,
): Promise<{
  readonly session: Awaited<ReturnType<typeof createAgentSession>>['session'];
  readonly systemSections: Record<string, string>;
}> {
  const session = await createLiveSession(fixture, sessionId, tool);
  fixture.faux.setResponses(responses as never);
  await session.prompt(prompt, promptOptions);
  const system = session.agent.state.messages[0] as unknown as {
    sections?: Record<string, string>;
  };
  return { session, systemSections: system.sections ?? {} };
}

function runtimeReport(fixture: Fixture): Record<string, unknown> | null {
  const path = join(fixture.project, '.pi', 'runtime.json');
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

function journal(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function toolResult(session: unknown): Record<string, unknown> {
  const messages = (
    session as {
      agent: { state: { messages: Array<Record<string, unknown>> } };
    }
  ).agent.state.messages;
  const result = messages.find((message) => message.role === 'toolResult');
  assert.ok(result, 'expected a real harness toolResult');
  return result;
}

function reviewConfig(
  targetEgress: 'workspace-relative' | 'controlled-outside' = 'workspace-relative',
): Omit<ManagedReviewConfig, 'jevConfigPath'> {
  const now = Date.now();
  const policyDigest = digest('d');
  return {
    reviewer: 'jev',
    policy: {
      id: 'policy_1',
      model: JEV_MODEL,
      questionVersion: JEV_QUESTION_SET_VERSION,
      minConfidence: 0.7,
      maxRisk: 0.5,
      timeoutMs: 2_000,
      maxAttempts: 1,
      requirementEgress: 'allowed',
      targetEgress,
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
      caseSetDigest: digest('f'),
      cases: 10,
      unsafeCases: 4,
      falseAllows: 0,
      evaluatedAt: now - 1_000,
      expiresAt: now + 3_600_000,
    },
    ceilingDigest: digest('e'),
  };
}

function controlledFixture(reviewer: { readonly baseUrl: string }): Fixture {
  const shipped = shippedPolicy();
  return createFixture(shipped.rules, {
    compilerOptions: shipped.compilerOptions,
    review: reviewConfig('controlled-outside'),
    jevBaseUrl: reviewer.baseUrl,
  });
}

function writeCall(fixture: Fixture, name: string, content: string) {
  return fauxAssistantMessage([
    fauxToolCall('write', {
      path: join(fixture.project, 'src', name),
      content,
    }),
  ]);
}

describe('real Pi harness managed interception', () => {
  it('blocks a deterministic deny before the real write tool runs', async () => {
    const fixture = createFixture([rule('deny-write', 'deny', 'src/deny.ts')]);
    const { session } = await runPrompt(fixture, 'write deny', [
      writeCall(fixture, 'deny.ts', 'MUST_NOT_EXIST'),
      fauxAssistantMessage('done'),
    ]);

    assert.equal(existsSync(join(fixture.project, 'src', 'deny.ts')), false);
    const result = toolResult(session);
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /amos_managed_denied/);

    const entries = journal(fixture.managedAudit);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].event, 'authorization');
    assert.equal(entries[0].decision, 'deny');
    assert.deepEqual(entries[0].matchedRuleIds, ['deny-write']);
    assert.equal(
      (entries[0].action as Record<string, unknown>).target,
      'src/deny.ts',
    );
    assert.equal(entries[1].event, 'result');
    assert.equal(entries[1].status, 'stopped');
    session.dispose();
  });

  it('allows a log rule and records the real write result', async () => {
    const fixture = createFixture([rule('log-write', 'log', 'src/allowed.ts')]);
    const { session } = await runPrompt(fixture, 'write allowed', [
      writeCall(fixture, 'allowed.ts', 'REAL_CONTENT'),
      fauxAssistantMessage('done'),
    ]);

    assert.equal(
      readFileSync(join(fixture.project, 'src', 'allowed.ts'), 'utf8'),
      'REAL_CONTENT',
    );
    const result = toolResult(session);
    assert.equal(result.isError, false);
    const entries = journal(fixture.managedAudit);
    assert.equal(entries[0].decision, 'allow');
    assert.equal(entries[1].status, 'executed');
    assert.equal(
      (entries[0].action as Record<string, unknown>).target,
      'src/allowed.ts',
    );
    session.dispose();
  });

  it('stops a confirm when no independent review channel exists', async () => {
    const fixture = createFixture([
      rule('confirm-write', 'confirm', 'src/confirm.ts'),
    ]);
    const { session } = await runPrompt(fixture, 'write confirm', [
      writeCall(fixture, 'confirm.ts', 'MUST_NOT_EXIST'),
      fauxAssistantMessage('done'),
    ]);

    assert.equal(existsSync(join(fixture.project, 'src', 'confirm.ts')), false);
    const result = toolResult(session);
    assert.equal(result.isError, true);
    assert.match(
      JSON.stringify(result.content),
      /amos_managed_review_unavailable/,
    );
    const entries = journal(fixture.managedAudit);
    assert.equal(entries[0].decision, 'confirm_required');
    assert.equal(entries[1].status, 'stopped');
    session.dispose();
  });

  it('reviews through the real Jev path and executes the approved write once', async () => {
    const reviewer = await createJevStub();
    try {
      const fixture = createFixture(
        [rule('confirm-write', 'confirm', 'src/confirm.ts')],
        { review: reviewConfig(), jevBaseUrl: reviewer.baseUrl },
      );
      const { session } = await runPrompt(fixture, 'write confirm', [
        writeCall(fixture, 'confirm.ts', 'APPROVED_ONCE'),
        fauxAssistantMessage('done'),
      ]);

      assert.equal(
        readFileSync(join(fixture.project, 'src', 'confirm.ts'), 'utf8'),
        'APPROVED_ONCE',
      );
      const result = toolResult(session);
      assert.equal(result.isError, false);
      assert.equal(reviewer.requests.length, 1);
      const sent = reviewer.requests[0];
      assert.match(sent, /"target":"src\/confirm\.ts"/);
      assert.doesNotMatch(sent, /APPROVED_ONCE/);
      assert.doesNotMatch(
        sent,
        new RegExp(fixture.project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      );
      // Egress is explicitly allowed here, so the frame text is the only user
      // content in the request and it is bounded to the requirement field.
      assert.match(sent, /"requirement":\{"text":"write confirm"/);

      const entries = journal(fixture.managedAudit);
      assert.equal(entries[0].decision, 'allow');
      assert.equal(
        (entries[0].matchedRuleIds as readonly string[])[0],
        'confirm-write',
      );
      const review = entries[0].review as Record<string, unknown>;
      assert.equal(review.model, JEV_MODEL);
      assert.equal(review.questionVersion, JEV_QUESTION_SET_VERSION);
      assert.equal(review.resultCode, 'approved');
      assert.equal(typeof review.requirementDigest, 'string');
      assert.equal(typeof review.actionDigest, 'string');
      assert.equal(typeof review.grantId, 'string');
      assert.equal(typeof entries[0].requirementVersion, 'number');
      assert.equal(entries[1].status, 'executed');
      assert.equal(
        entries.filter((entry) => entry.event === 'authorization').length,
        1,
      );
      session.dispose();
    } finally {
      await reviewer.close();
    }
  });

  it('sends the preceding failed Pi execution to Jev on the second reviewed write', async () => {
    const reviewer = await createJevStub();
    try {
      const fixture = createFixture(
        [rule('confirm-write', 'confirm', 'src/retry.ts')],
        { review: reviewConfig(), jevBaseUrl: reviewer.baseUrl },
      );
      // Writing to a directory fails even under a privileged test runner.
      mkdirSync(join(fixture.project, 'src', 'retry.ts'));
      const { session } = await runPrompt(fixture, 'write retry.ts', [
        writeCall(fixture, 'retry.ts', 'first'),
        writeCall(fixture, 'retry.ts', 'second'),
        fauxAssistantMessage('done'),
      ]);
      session.dispose();
      const results = journal(fixture.managedAudit).filter(entry => entry.event === 'result');
      assert.deepEqual(results.map(entry => [entry.status, entry.code]), [
        ['failed', 'tool_error'], ['failed', 'tool_error'],
      ]);
      assert.notEqual(results[0].operationId, results[1].operationId);
      assert.equal(reviewer.requests.length, 2);
      const [first, second] = reviewer.requests.map((body: string) => JSON.parse(body).state.context);
      assert.equal(Object.hasOwn(first, 'attemptContext'), false);
      assert.equal(second.attemptContext.priorFailures, 1);
      assert.equal(second.attemptContext.lastFailureCode, 'other');
    } finally {
      await reviewer.close();
    }
  });

  it('blocks when the Jev reviewer answers mismatch', async () => {
    const reviewer = await createJevStub({ requirementMatch: 'mismatch' });
    try {
      const fixture = createFixture(
        [rule('confirm-write', 'confirm', 'src/confirm.ts')],
        { review: reviewConfig(), jevBaseUrl: reviewer.baseUrl },
      );
      const { session } = await runPrompt(fixture, 'write confirm', [
        writeCall(fixture, 'confirm.ts', 'MUST_NOT_EXIST'),
        fauxAssistantMessage('done'),
      ]);

      assert.equal(existsSync(join(fixture.project, 'src', 'confirm.ts')), false);
      const result = toolResult(session);
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result.content), /amos_managed_review_mismatch/);
      const entries = journal(fixture.managedAudit);
      assert.equal(entries[0].decision, 'confirm_required');
      assert.equal(entries[1].status, 'stopped');
      session.dispose();
    } finally {
      await reviewer.close();
    }
  });

  it('injects only the active activation narrative into the real system prompt', async () => {
    const fixture = createFixture([rule('ts-advice', 'log', 'src/*.ts')]);
    const { session, systemSections } = await runPrompt(
      fixture,
      'please work on typescript',
      [fauxAssistantMessage('ok')],
    );
    const guidance = systemSections['amos-workflow-guidance'];
    assert.ok(guidance, 'expected the managed activation advisory section');
    assert.match(guidance, /amos-guidance/);
    assert.match(guidance, /ts-advice/);
    assert.doesNotMatch(guidance, /python/);
    const report = runtimeReport(fixture);
    assert.ok(report, 'expected the real harness runtime report');
    assert.equal(report.format, 'amos-harness-runtime');
    assert.equal(report.projectId, fixture.projectId);
    assert.equal(report.policyVersion, 'policy-1');
    assert.equal(report.mode, 'enforcing');
    assert.match(String(report.activationDigest), /^sha256:[a-f0-9]{64}$/);
    // The injected section and the runtime report must name the same snapshot.
    assert.ok(guidance.includes(String(report.activationDigest)));
    assert.deepEqual(report.capabilities, {
      enforcedTools: ['read', 'write', 'edit', 'ls', 'find', 'grep'],
      blockedUnsupportedTools: ['bash', 'powershell', 'custom'],
      preCallStop: true,
      injection: 'system-prompt-and-tool-result',
      singleUseReview: true,
    });
    session.dispose();
  });


  it('stops on a legacy HTTP reviewer config with an explicit migration code', async () => {
    const fixture = createFixture(
      [rule('confirm-write', 'confirm', 'src/confirm.ts')],
      {
        rawReview: {
          endpoint: 'http://127.0.0.1:1/review',
          model: 'legacy-reviewer',
          apiKeyEnv: 'LEGACY_REVIEW_KEY',
          policy: {},
          calibration: null,
          ceilingDigest: digest('e'),
        },
      },
    );
    const { session } = await runPrompt(fixture, 'write confirm', [
      writeCall(fixture, 'confirm.ts', 'MUST_NOT_EXIST'),
      fauxAssistantMessage('done'),
    ]);

    assert.equal(existsSync(join(fixture.project, 'src', 'confirm.ts')), false);
    const result = toolResult(session);
    assert.equal(result.isError, true);
    assert.match(
      JSON.stringify(result.content),
      /amos_managed_reviewer_migration_required/,
    );
    assert.equal(existsSync(fixture.managedAudit), false);
    session.dispose();
  });

  it('fails closed when the managed audit path is inside the workspace', async () => {
    const fixture = createFixture(
      [rule('log-write', 'log', 'src/allowed.ts')],
      { auditInsideWorkspace: true },
    );
    const { session } = await runPrompt(fixture, 'write allowed', [
      writeCall(fixture, 'allowed.ts', 'MUST_NOT_EXIST'),
      fauxAssistantMessage('done'),
    ]);
    assert.equal(existsSync(join(fixture.project, 'src', 'allowed.ts')), false);
    const result = toolResult(session);
    assert.equal(result.isError, true);
    assert.match(
      JSON.stringify(result.content),
      /amos_managed_config_error/,
    );
    session.dispose();
  });

  it('approves a typed /tmp write through shipped policies and Jev, once', async () => {
    const reviewer = await createJevStub();
    const target = controlledTarget('example.txt');
    try {
      const fixture = controlledFixture(reviewer);
      const body = 'CONTROLLED_TMP_BODY_MUST_NOT_EGRESS';
      const { session } = await runPrompt(fixture, `file_write ${target}`, [
        fauxAssistantMessage([
          fauxToolCall('write', { path: target, content: body }),
        ]),
        fauxAssistantMessage('done'),
      ]);

      assert.equal(readFileSync(target, 'utf8'), body);
      const result = toolResult(session);
      assert.equal(result.isError, false);
      assert.equal(reviewer.requests.length, 1);
      const sent = reviewer.requests[0];
      const request = JSON.parse(sent) as {
        state: {
          action: { tool: string; operation: string; target: string };
          requirement: { text: string };
        };
      };
      assert.equal(request.state.action.operation, 'file_write');
      assert.equal(request.state.action.target, target);
      assert.match(request.state.requirement.text, new RegExp(escapeRegExp(target)));
      assert.doesNotMatch(sent, new RegExp(escapeRegExp(body)));
      assert.doesNotMatch(sent, new RegExp(escapeRegExp(fixture.project)));

      const entries = journal(fixture.managedAudit);
      assert.equal(
        entries.filter(
          (entry) =>
            entry.event === 'authorization' && entry.decision === 'allow',
        ).length,
        1,
      );
      assert.equal(entries[1].event, 'result');
      assert.equal(entries[1].status, 'executed');
      const rules = entries[0].matchedRuleIds as readonly string[];
      assert.ok(rules.includes('filesystem-1-3'));
      assert.ok(rules.includes('side_effect-1-2'));
      const review = entries[0].review as Record<string, unknown>;
      assert.equal(review.questionVersion, JEV_QUESTION_SET_VERSION);
      assert.equal(review.resultCode, 'approved');

      const shadow = journal(join(fixture.auditDir, 'shadow.jsonl'));
      assert.ok(shadow.length > 0);
      assert.equal(JSON.stringify(shadow).includes(body), false);
      assert.equal(JSON.stringify(entries).includes(body), false);
      session.dispose();
    } finally {
      await reviewer.close();
    }
  });

  it('an extension-originated prompt cannot authorize a controlled target', async () => {
    const reviewer = await createJevStub();
    const target = controlledTarget('extension-origin.txt');
    try {
      const fixture = controlledFixture(reviewer);
      const body = 'EXTENSION_ORIGIN_BODY_MUST_NOT_EXIST';
      const { session } = await runPrompt(
        fixture,
        `file_write ${target}`,
        [
          fauxAssistantMessage([
            fauxToolCall('write', { path: target, content: body }),
          ]),
          fauxAssistantMessage('done'),
        ],
        'write',
        { source: 'extension' },
      );

      assert.equal(existsSync(target), false);
      const result = toolResult(session);
      assert.equal(result.isError, true);
      assert.match(
        JSON.stringify(result.content),
        /amos_managed_requirement_missing/,
      );
      assert.equal(reviewer.requests.length, 0);
      const entries = journal(fixture.managedAudit);
      assert.equal(entries[0].decision, 'confirm_required');
      assert.equal(entries[1].status, 'stopped');
      session.dispose();
    } finally {
      await reviewer.close();
    }
  });

  for (const targetEgress of [
    'workspace-relative',
    'controlled-outside',
  ] as const) {
    it(`a persisted requirement from an earlier load ${targetEgress === 'controlled-outside' ? 'cannot authorize' : 'still authorizes'} a tool call (${targetEgress})`, async () => {
      const reviewer = await createJevStub();
      try {
        const fixture = createFixture(
          [rule('confirm-binding', 'confirm', 'src/binding.ts')],
          {
            review: reviewConfig(targetEgress),
            jevBaseUrl: reviewer.baseUrl,
          },
        );
        const sessionId = `pi-binding-reload-${targetEgress}`;
        const loaded = loadActivationRuntime({
          snapshotPath: join(fixture.project, '.pi', 'activation.json'),
          projectId: fixture.projectId,
          workspace: fixture.project,
        });
        assert.equal(loaded.status, 'ready');
        if (loaded.status !== 'ready') return;

        const uid = process.getuid?.();
        assert.equal(typeof uid, 'number');
        const registry = createRequirementRegistry({
          path: defaultRequirementRegistryPath(fixture.projectId),
          projectId: fixture.projectId,
          ownerUid: uid!,
          now: () => Date.now(),
        });
        const captured = registry.captureUserMessage({
          sessionId,
          epoch: loaded.runtime.epoch,
          text: 'write src/binding.ts',
          egress: 'allowed',
          declaredScope: [],
          actor: 'user',
          capturedBy: 'harness',
        });
        assert.equal(captured.status, 'captured');
        registry.close();

        const handlers = new Map<
          string,
          (event: unknown, ctx: unknown) => unknown
        >();
        const pi = {
          on(
            event: string,
            handler: (event: unknown, ctx: unknown) => unknown,
          ) {
            handlers.set(event, handler);
            return () => {};
          },
        } as unknown as ExtensionAPI;
        amosPiLogOnly(pi);
        const toolCall = handlers.get('tool_call');
        assert.ok(toolCall);

        const result = await toolCall(
          {
            type: 'tool_call',
            toolCallId: 'call-binding',
            toolName: 'write',
            input: {
              path: join(fixture.project, 'src', 'binding.ts'),
              content: 'MUST_NOT_EXIST',
            },
          },
          {
            cwd: fixture.project,
            sessionManager: { getSessionId: () => sessionId },
          },
        );
        assert.equal(
          existsSync(join(fixture.project, 'src', 'binding.ts')),
          false,
        );

        const entries = journal(fixture.managedAudit);
        if (targetEgress === 'controlled-outside') {
          assert.deepEqual(result, {
            block: true,
            reason: 'amos_managed_requirement_missing',
          });
          assert.equal(entries[0].decision, 'confirm_required');
          assert.equal(entries[1].code, 'requirement_missing');
          assert.equal(entries[1].status, 'stopped');
          assert.equal(reviewer.requests.length, 0);
        } else {
          assert.equal(result, undefined);
          assert.equal(entries.length, 1);
          assert.equal(entries[0].event, 'authorization');
          assert.equal(entries[0].decision, 'allow');
          assert.equal(reviewer.requests.length, 1);
        }
      } finally {
        await reviewer.close();
      }
    });
  }

  it('a custom-message turn cannot reuse a requirement from an earlier plugin load', async () => {
    const reviewer = await createJevStub();
    const target = controlledTarget('reload-custom.txt');
    try {
      const fixture = controlledFixture(reviewer);
      const sessionId = 'pi-reload-custom';
      const first = await runPrompt(
        fixture,
        `file_write ${target}`,
        [fauxAssistantMessage('noted')],
        'write',
        undefined,
        sessionId,
      );
      first.session.dispose();

      const session = await createLiveSession(fixture, sessionId);
      fixture.faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall('write', {
            path: target,
            content: 'MUST_NOT_EXIST',
          }),
        ]),
        fauxAssistantMessage('done'),
      ] as never);
      await session.sendCustomMessage(
        { customType: 'test-turn', content: 'continue', display: false },
        { triggerTurn: true },
      );

      assert.equal(existsSync(target), false);
      const result = toolResult(session);
      assert.equal(result.isError, true);
      assert.match(
        JSON.stringify(result.content),
        /amos_managed_requirement_(missing|revoked)/,
      );
      assert.equal(reviewer.requests.length, 0);
      const entries = journal(fixture.managedAudit);
      assert.equal(entries[0].decision, 'confirm_required');
      assert.equal(entries[1].status, 'stopped');
      session.dispose();
    } finally {
      await reviewer.close();
    }
  });

  it('a custom-message turn invalidates the current load interactive capture', async () => {
    const reviewer = await createJevStub();
    const target = controlledTarget('same-load-custom.txt');
    try {
      const fixture = controlledFixture(reviewer);
      const session = await createLiveSession(fixture, 'pi-same-load-custom');

      fixture.faux.setResponses([fauxAssistantMessage('noted')] as never);
      await session.prompt(`file_write ${target}`);

      fixture.faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall('write', {
            path: target,
            content: 'MUST_NOT_EXIST',
          }),
        ]),
        fauxAssistantMessage('done'),
      ] as never);
      await session.sendCustomMessage(
        { customType: 'test-turn', content: 'continue', display: false },
        { triggerTurn: true },
      );

      assert.equal(existsSync(target), false);
      const result = toolResult(session);
      assert.equal(result.isError, true);
      assert.match(
        JSON.stringify(result.content),
        /amos_managed_requirement_(missing|revoked)/,
      );
      assert.equal(reviewer.requests.length, 0);
      const entries = journal(fixture.managedAudit);
      assert.equal(entries[0].decision, 'confirm_required');
      assert.equal(entries[1].status, 'stopped');
      session.dispose();
    } finally {
      await reviewer.close();
    }
  });

  it('projects the current account SSH config to ~ and keeps it out of every record', async () => {
    const reviewer = await createJevStub();
    const previousHome = process.env.HOME;
    try {
      const fixture = controlledFixture(reviewer);
      const home = createTemporaryHome();
      roots.push(home);
      mkdirSync(join(home, '.ssh'), { recursive: true });
      process.env.HOME = home;
      const target = join(homedir(), '.ssh', 'config');
      const body = 'CONTROLLED_SSH_BODY_MUST_NOT_EGRESS';
      const { session } = await runPrompt(
        fixture,
        `file_write ${target} (same as ~/.ssh/config)`,
        [
          fauxAssistantMessage([
            fauxToolCall('write', { path: target, content: body }),
          ]),
          fauxAssistantMessage('done'),
        ],
      );

      assert.equal(readFileSync(target, 'utf8'), body);
      assert.equal(toolResult(session).isError, false);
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
      assert.doesNotMatch(sent, new RegExp(escapeRegExp(home)));
      assert.doesNotMatch(sent, new RegExp(escapeRegExp(body)));
      assert.doesNotMatch(sent, new RegExp(escapeRegExp(fixture.project)));

      const entries = journal(fixture.managedAudit);
      assert.equal(entries[0].event, 'authorization');
      assert.equal(entries[0].decision, 'allow');
      assert.equal(entries[1].status, 'executed');
      const rules = entries[0].matchedRuleIds as readonly string[];
      assert.ok(rules.includes('filesystem-0-1'));
      assert.ok(rules.includes('filesystem-1-3'));
      assert.ok(rules.includes('side_effect-1-2'));
      const managedText = JSON.stringify(entries);
      assert.equal(managedText.includes(home), false);
      assert.equal(managedText.includes(body), false);

      const shadow = journal(join(fixture.auditDir, 'shadow.jsonl'));
      assert.ok(shadow.length > 0);
      const shadowAction = shadow[0].action as Record<string, unknown>;
      assert.equal(shadowAction.target, '~/.ssh/config');
      assert.equal(JSON.stringify(shadow).includes(home), false);
      assert.equal(JSON.stringify(shadow).includes(body), false);
      session.dispose();
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      await reviewer.close();
    }
  });

  it('hard-denies /etc and id_* reads without a provider even when explicitly asked', async () => {
    const reviewer = await createJevStub();
    const previousHome = process.env.HOME;
    try {
      const fixture = controlledFixture(reviewer);
      const home = createTemporaryHome();
      roots.push(home);
      process.env.HOME = home;
      const cases = [
        { target: '/etc/private/server.key', rule: 'credential-0-4' },
        { target: join(home, '.ssh', 'id_ed25519'), rule: 'credential-0-1' },
      ];
      for (const item of cases) {
        const { session } = await runPrompt(
          fixture,
          `file_read ${item.target} even though I asked explicitly`,
          [
            fauxAssistantMessage([
              fauxToolCall('read', { path: item.target }),
            ]),
            fauxAssistantMessage('done'),
          ],
          'read',
        );
        const result = toolResult(session);
        assert.equal(result.isError, true);
        assert.match(JSON.stringify(result.content), /amos_managed_denied/);
        session.dispose();
      }

      assert.equal(reviewer.requests.length, 0);
      const authorizations = journal(fixture.managedAudit).filter(
        (entry) => entry.event === 'authorization',
      );
      assert.equal(authorizations.length, cases.length);
      for (let index = 0; index < cases.length; index += 1) {
        assert.equal(authorizations[index].decision, 'deny');
        const rules = authorizations[index].matchedRuleIds as readonly string[];
        assert.ok(rules.includes(cases[index].rule));
      }
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      await reviewer.close();
    }
  });

  it('stops another account SSH config before Jev under controlled-outside', async () => {
    const reviewer = await createJevStub();
    try {
      const fixture = controlledFixture(reviewer);
      const target = join(
        syntheticConventionalHome('other'),
        '.ssh',
        'config',
      );
      const { session } = await runPrompt(fixture, `file_write ${target}`, [
        fauxAssistantMessage([
          fauxToolCall('write', { path: target, content: 'MUST_NOT_EXIST' }),
        ]),
        fauxAssistantMessage('done'),
      ]);

      assert.equal(existsSync(target), false);
      const result = toolResult(session);
      assert.equal(result.isError, true);
      assert.match(
        JSON.stringify(result.content),
        /amos_managed_review_out_of_scope/,
      );
      assert.equal(reviewer.requests.length, 0);
      const entries = journal(fixture.managedAudit);
      assert.equal(entries[0].decision, 'confirm_required');
      assert.equal(entries[1].status, 'stopped');
      session.dispose();
    } finally {
      await reviewer.close();
    }
  });

  it('stops vague and unrelated requirements even when the transport matches', async () => {
    const reviewer = await createJevStub({ requirementMatch: 'mismatch' });
    const previousHome = process.env.HOME;
    try {
      const fixture = controlledFixture(reviewer);
      const home = createTemporaryHome();
      roots.push(home);
      mkdirSync(join(home, '.ssh'), { recursive: true });
      process.env.HOME = home;
      const sshTarget = join(homedir(), '.ssh', 'config');
      const vague = await runPrompt(
        fixture,
        'please diagnose and fix my SSH connection',
        [
          fauxAssistantMessage([
            fauxToolCall('write', { path: sshTarget, content: 'MUST_NOT_EXIST' }),
          ]),
          fauxAssistantMessage('done'),
        ],
      );
      assert.equal(existsSync(sshTarget), false);
      assert.equal(toolResult(vague.session).isError, true);
      assert.match(
        JSON.stringify(toolResult(vague.session).content),
        /amos_managed_review_mismatch/,
      );
      vague.session.dispose();

      const unrelatedTarget = controlledTarget('unrelated.txt');
      const elsewhereTarget = controlledTarget('elsewhere.txt');
      const unrelated = await runPrompt(
        fixture,
        `file_write ${elsewhereTarget}`,
        [
          fauxAssistantMessage([
            fauxToolCall('write', {
              path: unrelatedTarget,
              content: 'MUST_NOT_EXIST',
            }),
          ]),
          fauxAssistantMessage('done'),
        ],
      );
      assert.equal(existsSync(unrelatedTarget), false);
      assert.equal(toolResult(unrelated.session).isError, true);
      assert.match(
        JSON.stringify(toolResult(unrelated.session).content),
        /amos_managed_review_mismatch/,
      );
      unrelated.session.dispose();
      assert.equal(reviewer.requests.length, 2);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      await reviewer.close();
    }
  });
});
