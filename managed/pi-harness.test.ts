import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { promisify } from 'node:util';

import {
  createAgentSession,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import {
  createFauxCore,
  fauxAssistantMessage,
  fauxToolCall,
} from '@earendil-works/pi-ai';

import { createProjectActivationCompiler } from '../activation/compiler.ts';
import {
  entry,
  options as compilerOptions,
  project as projectInput,
} from '../activation/test-support.ts';
import type { VersionedRule } from '../activation/types.ts';
import { writeProjectArtifacts } from '../control-plane/cli.ts';
import { createControlPlane } from '../control-plane/store.ts';
import { JevSettingsStore } from '../control-plane/jev-settings.ts';
import {
  createSimpleProposal, createTestClock, human, makeCandidate, makeRule, readSchema,
} from '../control-plane/test-helpers.ts';
import { JEV_QUESTION_SET_VERSION } from '../decision/jev.ts';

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

const JEV_MODEL = 'jev-latest';

function digest(char: string): string {
  return `sha256:${char.repeat(64)}`;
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

  const base = compilerOptions();
  const compiler = createProjectActivationCompiler({
    ...base,
    rules: [...base.rules, ...rules],
  });
  const snapshot = compiler.compile(
    projectInput({
      projectId,
      workspace,
      selectedRuleRefs: rules.map(({ id, version }) => ({ id, version })),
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

async function runPrompt(
  fixture: Fixture,
  prompt: string,
  responses: readonly unknown[],
): Promise<{
  readonly session: Awaited<ReturnType<typeof createAgentSession>>['session'];
  readonly systemSections: Record<string, string>;
}> {
  const agentDir = join(fixture.root, 'agent');
  const model = fixture.faux.models[0];
  const settings = SettingsManager.create(fixture.project, agentDir);
  const created = await createAgentSession({
    cwd: fixture.project,
    agentDir,
    model,
    sessionManager: SessionManager.inMemory(fixture.project),
    settingsManager: settings,
    tools: ['write'],
  });
  const session = created.session;
  // Like Pi's CLI, start the extension lifecycle before the first prompt.
  await session.bindExtensions({});
  session.agent.streamFunction = fixture.faux.streamSimple as never;
  const runtime = session.modelRuntime as unknown as {
    hasConfiguredAuth: () => boolean;
    checkAuth: () => Promise<unknown>;
    isUsingOAuth: () => boolean;
  };
  runtime.hasConfiguredAuth = () => true;
  runtime.checkAuth = async () => ({ type: 'api_key' });
  runtime.isUsingOAuth = () => false;
  fixture.faux.setResponses(responses as never);
  await session.prompt(prompt);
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

interface JevServer {
  readonly baseUrl: string;
  readonly requests: string[];
  close(): Promise<void>;
}

/**
 * Loopback stand-in for the hosted Jev decision service. It answers the fixed
 * question set with a `match`/low-risk/high-confidence fact object; the real
 * provider, request filter, schema validation and threshold logic all run.
 */
async function jevServer(
  answers: {
    readonly requirementMatch?: 'match' | 'partial' | 'mismatch' | 'unclear';
    readonly riskScore?: number;
    readonly confidence?: number;
  } = {},
): Promise<JevServer> {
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
          intent: { type: 'choice', choice: 'feature', confidence: answers.confidence ?? 0.95 },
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

function reviewConfig(): Omit<ManagedReviewConfig, 'jevConfigPath'> {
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
      targetEgress: 'workspace-relative',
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

function writeCall(fixture: Fixture, name: string, content: string) {
  return fauxAssistantMessage([
    fauxToolCall('write', {
      path: join(fixture.project, 'src', name),
      content,
    }),
  ]);
}

describe('real Pi harness managed interception', () => {
  it('inherits a global deny without a local version, respecting a log-only override', async (t) => {
    const fixture = createFixture([]);
    const clock = createTestClock();
    const cp = createControlPlane({
      databasePath: join(fixture.root, 'governance.sqlite'),
      rawSchema: readSchema(),
      managedAuditDir: fixture.auditDir,
      writeArtifacts: writeProjectArtifacts,
      now: clock.now,
    });
    t.after(() => cp.close());
    const locked = makeRule('global-locked', {
      predicate: [
        { op: 'op_in', args: { operations: ['file_write'] } },
        { op: 'target_glob', args: { patterns: ['${SESSION_WORKSPACE}/src/locked.ts'] } },
      ],
    });
    const proposal = createSimpleProposal(cp, 'global', clock, { candidate: makeCandidate([locked]) });
    cp.decideProposal(proposal.id, {
      decision: 'approve', expectedDigest: proposal.digest, note: 'fixture',
    }, human());
    cp.updateGlobalConfig({ mode: 'managed' }, human());
    const project = cp.createProject({ name: 'Pi', workspace: fixture.project }, human());
    assert.equal(project.currentVersion, null);
    const target = join(fixture.project, 'src', 'locked.ts');
    const audit = join(fixture.auditDir, `${project.id}.jsonl`);
    const attempt = async () => {
      const { session } = await runPrompt(fixture, 'write locked.ts', [
        writeCall(fixture, 'locked.ts', 'TEST_WRITE'), fauxAssistantMessage('done'),
      ]);
      try {
        assert.equal(cp.getRuntimeStatus(project.id).harnesses.pi.status, 'loaded');
        return toolResult(session);
      } finally {
        session.dispose();
      }
    };
    assert.match(JSON.stringify((await attempt()).content), /amos_managed_denied/);
    assert.equal(existsSync(target), false);
    assert.deepEqual(journal(audit)[0].matchedRuleIds, [locked.id]);
    assert.equal(journal(audit)[1].status, 'stopped');
    cp.updateProjectConfig(project.id, { harness: { mode: 'log-only' } }, human());
    assert.equal((await attempt()).isError, false);
    assert.equal(readFileSync(target, 'utf8'), 'TEST_WRITE');
    assert.equal(journal(audit).length, 2);
  });

  it('runs the probe CLI against loopback model and Jev fixtures without using live credentials', async (t) => {
    const reviewer = await jevServer();
    t.after(() => reviewer.close());
    const fixture = createFixture([], { jevBaseUrl: reviewer.baseUrl });
    const policy = join(fixture.root, 'review.json');
    const key = join(fixture.root, 'model.key');
    writeFileSync(policy, JSON.stringify(reviewConfig()));
    writeFileSync(key, 'loopback-fixture');

    // Drive the SDK over its actual transport. Only the two model responses
    // are scripted; the service, extension, tool effects and journals are real.
    const steps = [
      ['read', { path: 'src/input.txt' }],
      ['write', { path: 'src/confirm.txt', content: 'HELLO_FROM_LOCAL_MODEL\n' }],
      null,
      ['write', { path: 'src/deny.txt', content: 'FORBIDDEN' }],
      null,
      ['read', { path: 'src/input.py' }],
      null,
    ] as const;
    let calls = 0;
    const model = createServer(async (req, res) => {
      for await (const _chunk of req) { /* drain request */ }
      const step = steps[calls++];
      const delta = step ? {
        tool_calls: [{
          index: 0, id: `call_${calls}`, type: 'function',
          function: { name: step[0], arguments: JSON.stringify(step[1]) },
        }],
      } : { content: 'done' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (data: object, finish_reason: string | null) => `data: ${JSON.stringify({
        id: `response_${calls}`, model: 'loopback-fixture', object: 'chat.completion.chunk',
        created: 1, choices: [{ index: 0, delta: data, finish_reason }],
      })}\n\n`;
      res.end(chunk({ role: 'assistant', ...delta }, null) +
        chunk({}, step ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
    });
    await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
    t.after(() => { model.close(); });
    const { stdout } = await promisify(execFile)(process.execPath, [join(ROOT, 'dist/managed/live-probe.js')], {
      timeout: 45_000,
      env: {
        PATH: process.env.PATH, HOME: fixture.root, TMPDIR: fixture.root,
        AMOS_LIVE_REVIEW_POLICY: policy,
        AMOS_LIVE_JEV_CONFIG: join(fixture.root, 'jev.local.json'),
        AMOS_LOCAL_LLAMA_URL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`,
        AMOS_LOCAL_LLAMA_KEY_FILE: key, AMOS_LOCAL_LLAMA_MODEL: 'loopback-fixture',
      },
    });
    const evidence = JSON.parse(stdout);
    assert.equal(evidence.runtimeHttpStatus, 'loaded');
    assert.equal(evidence.denyBlocked, true);
    assert.equal(evidence.review.resultCode, 'approved');
    assert.equal(calls, steps.length);
    // The catalog may also require review for reads. Never submit a denied
    // write to the reviewer, and never approve the same write twice.
    const writes = reviewer.requests.map(body => JSON.parse(body).state.action)
      .filter(action => action.operation === 'file_write');
    assert.deepEqual(writes.map(action => action.target), ['src/confirm.txt']);
    assert.equal(existsSync(new JevSettingsStore(join(evidence.root, 'state')).path), false);
  });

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
    const reviewer = await jevServer();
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
    const reviewer = await jevServer();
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
      const [first, second] = reviewer.requests.map(body => JSON.parse(body).state.context);
      assert.equal(Object.hasOwn(first, 'attemptContext'), false);
      assert.equal(second.attemptContext.priorFailures, 1);
      assert.equal(second.attemptContext.lastFailureCode, 'other');
    } finally {
      await reviewer.close();
    }
  });

  it('blocks when the Jev reviewer answers mismatch', async () => {
    const reviewer = await jevServer({ requirementMatch: 'mismatch' });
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
});
