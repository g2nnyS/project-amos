#!/usr/bin/env node
/**
 * Reproducible benchmark for the whole local governance flow.
 *
 * Starts the real compiled CLI `startServe` with the repository catalog and
 * guidance, then drives the public HTTP API against a fresh private state and
 * workspace. There are no mocks or cached responses.
 *
 * One measured round issues exactly 29 local HTTP requests in this order:
 *   session, password login, seed, create project, create/read/approve v1,
 *   read v1, five simulations, runtime v1, audit v1, create/approve v2,
 *   read v2, one v2 simulation, restore v1, approve rollback, read v3,
 *   five simulations, runtime v3, audit v3.
 *
 * The total timer starts immediately before the session request and stops
 * after the v3 audit response body is parsed. Service startup, password
 * enrollment, fixture files, deep assertions, and projection reads are outside
 * the timer.
 *
 * Password KDF time is captured around the production
 * PasswordStore.prototype.verify call used by the measured password login. It
 * is not a second KDF call; every round must show exactly one verifier call.
 *
 * Output is JSON lines: config, one line per attempted round, then a summary
 * with nearest-rank p50/p95. Credentials, cookies, and absolute temp names are
 * never printed. Failed rounds are retained in the output and force exit 1.
 *
 * Environment:
 *   AMOS_BENCH_ROUNDS   rounds to run (default 30)
 *   BENCH_TMPDIR        scratch base (takes precedence over TMPDIR)
 *   TMPDIR              scratch base fallback (default os.tmpdir())
 *
 * Scratch data is a fresh private mkdtemp() directory under the selected base.
 * Only directories created by this script are removed, in finally blocks.
 */

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROUNDS = 30;
const EXPECTED_REQUESTS = 29;
const EXPECTED_VERIFY_CALLS = 1;
const PROPOSAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const V2_RULE_ID = 'benchmark-v2-deny-notes-read';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');
const distDir = path.join(repoRoot, 'dist');
const cliPath = path.join(distDir, 'control-plane', 'cli.js');
const passwordPath = path.join(distDir, 'control-plane', 'password.js');
if (!existsSync(cliPath) || !existsSync(passwordPath)) {
  fail('compiled service is missing; run `npm run build:service` first');
}

const rounds = roundsFromEnv();
const scratch = scratchBase();
if (!existsSync(scratch.path)) fail('scratch base directory does not exist');
const scratchReal = await realpath(scratch.path);
assertOutsideRepo(scratchReal);

// Patch the real verifier before the CLI module loads, so startServe's own
// PasswordStore instances use this timing wrapper for the login verification.
const { PasswordStore } = await import(pathToFileURL(passwordPath).href);
const originalVerify = PasswordStore.prototype.verify;
let verifyCapture = null;
PasswordStore.prototype.verify = async function verifiedWithTiming(...args) {
  const startedAt = performance.now();
  try {
    return await originalVerify.apply(this, args);
  } finally {
    if (verifyCapture !== null) verifyCapture.push(performance.now() - startedAt);
  }
};
const { startServe } = await import(pathToFileURL(cliPath).href);

let workRoot = await mkdtemp(path.join(scratchReal, 'amos-governance-bench-'));
const results = [];
let anyFailure = false;

try {
  workRoot = await realpath(workRoot);
  print({
    type: 'config',
    rounds,
    scratchBase: scratch.source,
    node: process.version,
    repoRules: 26,
    timerBoundary:
      'first session request start through parsed v3 audit response body',
    verifierMeasurement:
      'one PasswordStore.prototype.verify call inside the measured password login',
  });

  for (let round = 1; round <= rounds; round += 1) {
    try {
      const record = await runRound(round);
      results.push(record);
      print(record);
    } catch (error) {
      anyFailure = true;
      const record = {
        type: 'round',
        round,
        ok: false,
        error: publicError(error),
        ...measuredFailureFields(error),
      };
      results.push(record);
      print(record);
    }
  }

  print(summarize(results));
  if (anyFailure) process.exitCode = 1;
} finally {
  PasswordStore.prototype.verify = originalVerify;
  await rm(workRoot, { recursive: true, force: true }).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// One round

async function runRound(round) {
  let runDir = await mkdtemp(path.join(workRoot, 'round-'));
  let server = null;
  let verifyTimes = null;
  let totalMs = null;

  try {
    runDir = await realpath(runDir);
    const dataDir = path.join(runDir, 'state');
    const workspace = path.join(runDir, 'workspace');
    const databasePath = path.join(dataDir, 'governance.sqlite');
    const password = randomBytes(24).toString('base64url');
    const humanToken = randomBytes(32).toString('base64url');
    const agentToken = randomBytes(32).toString('base64url');

    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await chmod(dataDir, 0o700);
    await mkdir(path.join(workspace, 'notes'), { recursive: true });
    await mkdir(path.join(workspace, 'data'), { recursive: true });
    await writeFile(path.join(workspace, 'notes', 'readme.md'), '# Benchmark notes\n');
    await writeFile(path.join(workspace, 'notes', 'guide.md'), '# Benchmark guide\n');
    await writeFile(path.join(workspace, 'data', 'input.csv'), 'id,value\n1,alpha\n');

    // Password is configured before the timer; the login below verifies it.
    const verifier = await PasswordStore.load(path.join(dataDir, 'human-password.json'));
    await verifier.setup(password);
    if (!verifier.configured) throw new Error('password was not configured');

    let tokenIndex = 0;
    server = await startServe({
      rootDir: repoRoot,
      dataDir,
      workspace,
      port: 0,
      apiOnly: true,
      tokenFactory: () => (tokenIndex++ === 0 ? humanToken : agentToken),
    });
    const base = server.url;
    const origin = base;
    const expiresAt = new Date(Date.now() + PROPOSAL_TTL_MS).toISOString();
    const actions = buildActions(workspace);

    let requests = 0;
    const call = (method, apiPath, options = {}) => {
      requests += 1;
      return httpCall(base, origin, method, apiPath, options);
    };

    verifyTimes = [];
    verifyCapture = verifyTimes;
    const startedAt = performance.now();

    const preauth = await call('GET', '/api/session');
    expectStatus(preauth, 200, 'session');
    const preauthCookie = firstCookie(preauth);
    const preauthCsrf = String(preauth.body.csrfToken);

    const login = await call('POST', '/api/login', {
      cookie: preauthCookie,
      csrf: preauthCsrf,
      body: { method: 'password', password },
    });
    expectStatus(login, 200, 'login');
    const auth = { cookie: firstCookie(login), csrf: String(login.body.csrfToken) };

    const get = async (apiPath, label, expected = 200) => {
      const response = await call('GET', apiPath, { auth });
      expectStatus(response, expected, label);
      return response.body;
    };
    const post = async (apiPath, body, label, expected = 200) => {
      const response = await call('POST', apiPath, { auth, body });
      expectStatus(response, expected, label);
      return response.body;
    };

    const seed = await get('/api/seed', 'seed');
    const project = await post('/api/projects', {
      name: `Governance benchmark ${round}`,
      workspace,
    }, 'createProject', 201);
    const projectId = String(project.id);
    const projectApi = (suffix) => `/api/projects/${encodeURIComponent(projectId)}/${suffix}`;

    const proposal1 = await post(projectApi('proposals'), {
      title: 'Publish repository governance baseline',
      rationale: 'Benchmark publication of the repository constraints/rules.yaml catalog.',
      baseVersion: 0,
      expiresAt,
      candidate: { rules: seed.rules, activation: seed.activation },
    }, 'createProposalV1', 201);
    const proposal1Read = await get(
      `/api/proposals/${encodeURIComponent(String(proposal1.id))}`,
      'getProposalV1',
    );
    const decision1 = await post(
      `/api/proposals/${encodeURIComponent(String(proposal1.id))}/decision`,
      {
        decision: 'approve',
        note: 'Benchmark approval of the repository baseline.',
        expectedDigest: String(proposal1.digest),
      },
      'approveV1',
    );
    const version1 = await get(projectApi('versions/1'), 'readVersion1');

    const simulate1 = [];
    for (const action of actions) {
      simulate1.push(await post(projectApi('simulate'), { action }, 'simulateV1'));
    }
    const runtime1 = await get(projectApi('runtime'), 'runtimeV1');
    const audit1 = await get(
      `/api/audit?projectId=${encodeURIComponent(projectId)}&limit=200`,
      'auditV1',
    );

    const denyRule = buildV2DenyRule(seed.rules[0], workspace);
    const proposal2 = await post(projectApi('proposals'), {
      title: 'Publish stricter benchmark policy v2',
      rationale: 'Adds a benchmark-only project rule that denies reads in the notes fixture.',
      baseVersion: 1,
      expiresAt,
      candidate: {
        rules: [...seed.rules, denyRule],
        activation: seed.activation,
      },
    }, 'createProposalV2', 201);
    const decision2 = await post(
      `/api/proposals/${encodeURIComponent(String(proposal2.id))}/decision`,
      {
        decision: 'approve',
        note: 'Benchmark approval of the stricter v2 policy.',
        expectedDigest: String(proposal2.digest),
      },
      'approveV2',
    );
    const version2 = await get(projectApi('versions/2'), 'readVersion2');
    const simulateV2 = await post(projectApi('simulate'), { action: actions[0] }, 'simulateV2');

    const restore = await post(projectApi('versions/1/restore'), {
      title: 'Restore repository baseline from v1',
      rationale: 'Benchmark rollback that restores the v1 candidate as a new version.',
      baseVersion: 2,
      expiresAt,
    }, 'createRollback', 201);
    const rollbackDecision = await post(
      `/api/proposals/${encodeURIComponent(String(restore.id))}/decision`,
      {
        decision: 'approve',
        note: 'Benchmark approval of the v1 rollback.',
        expectedDigest: String(restore.digest),
      },
      'approveRollback',
    );
    const version3 = await get(projectApi('versions/3'), 'readVersion3');

    const simulate3 = [];
    for (const action of actions) {
      simulate3.push(await post(projectApi('simulate'), { action }, 'simulateV3'));
    }
    const runtime3 = await get(projectApi('runtime'), 'runtimeV3');
    const audit3 = await get(
      `/api/audit?projectId=${encodeURIComponent(projectId)}&limit=200`,
      'auditV3',
    );

    totalMs = performance.now() - startedAt;
    verifyCapture = null;
    const verificationTimes = verifyTimes;

    // Deep correctness and file checks happen outside the total timer.
    try {
      assert.ok(existsSync(databasePath), 'on-disk SQLite database was not created');
      assertRound({
        requests,
        verificationTimes,
        preauth: preauth.body,
        login: login.body,
        seed,
        project,
        proposal1,
        proposal1Read,
        decision1,
        version1,
        simulate1,
        runtime1,
        audit1,
        denyRule,
        proposal2,
        decision2,
        version2,
        simulateV2,
        restore,
        rollbackDecision,
        version3,
        simulate3,
        runtime3,
        audit3,
        workspace,
      });
      const projectionPolicyVersion = await assertProjection(workspace, version3);
      return {
        type: 'round',
        round,
        ok: true,
        totalMs: millis(totalMs),
        loginVerifyMs: millis(verificationTimes[0]),
        verifierCalls: verificationTimes.length,
        httpRequests: requests,
        checks: {
          seedRules: seed.rules.length,
          v1Rules: version1.candidate.rules.length,
          enforcementRules: runtimeIds(version1.snapshot.activationSnapshot).length,
          simulateV1: simulate1.map((item) => item.verdict),
          simulateV2: simulateV2.verdict,
          rollbackVersion: version3.version,
          rollbackMatchesV1: true,
          projectionPolicyVersion,
          auditEvents: audit3.items.length,
        },
      };
    } catch (error) {
      error.benchTotalMs = totalMs;
      error.benchVerifyMs = verificationTimes[0];
      error.benchRequests = requests;
      error.benchVerifierCalls = verificationTimes.length;
      throw error;
    }
  } finally {
    verifyCapture = null;
    if (server !== null) await server.close().catch(() => undefined);
    await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Correctness checks (outside the timer)

function assertRound(input) {
  const {
    requests, verificationTimes, preauth, login, seed, project,
    proposal1, proposal1Read, decision1, version1, simulate1,
    runtime1, audit1, proposal2, decision2, version2, simulateV2,
    restore, rollbackDecision, version3, simulate3, runtime3, audit3,
    workspace,
  } = input;

  assert.equal(requests, EXPECTED_REQUESTS, 'unexpected HTTP request count');
  assert.equal(verificationTimes.length, EXPECTED_VERIFY_CALLS, 'unexpected verifier call count');
  assert.ok(verificationTimes[0] > 0, 'login verifier timing was not positive');

  // Session and real password login.
  assert.equal(preauth.authenticated, false);
  assert.equal(typeof preauth.csrfToken, 'string');
  assert.equal(login.authenticated, true);
  assert.equal(login.role, 'human');

  // Repository catalog and project.
  assert.equal(seed.rules.length, 26, 'seed is not the 26-rule catalog');
  assert.equal(project.kind, 'project');
  assert.equal(project.currentVersion, null);
  assert.equal(project.workspace, workspace);

  // Immutable v1 proposal, approval, and publication.
  assert.equal(proposal1.status, 'pending');
  assert.equal(proposal1Read.digest, proposal1.digest);
  assert.deepEqual(proposal1Read.candidate, proposal1.candidate);
  assert.deepEqual(proposal1Read.candidate, {
    rules: seed.rules,
    activation: seed.activation,
  });
  assert.equal(decision1.status, 'approved');
  assert.equal(decision1.publishedVersion, 1);
  assert.equal(version1.version, 1);
  assert.equal(version1.candidate.rules.length, 26);
  assert.deepEqual(version1.candidate.rules, seed.rules);

  const snapshot1 = version1.snapshot.activationSnapshot;
  const deterministicIds = seed.rules
    .filter((rule) => rule.expressivity === 'deterministic')
    .map((rule) => rule.id);
  assert.equal(snapshot1.format, 'amos-unified-rule-catalog');
  assert.equal(snapshot1.project.projectId, project.id);
  assert.equal(snapshot1.project.workspace, workspace);
  assert.equal(snapshot1.project.projectConfigVersion, 'policy-v1');
  assert.equal(snapshot1.epoch, 1);
  assert.ok(
    snapshot1.activeRules.some((rule) => rule.provenance?.kind === 'guidance-pack-seed'),
    'guidance catalog was not activated',
  );
  for (const rule of seed.rules) {
    assert.ok(snapshot1.activeRules.some((active) => active.id === rule.id));
  }
  assertSameIds(runtimeIds(snapshot1), deterministicIds);

  // Fixed benign mix: four in-workspace reads log, one unmatched action allows.
  assert.deepEqual(
    simulate1.map((item) => item.verdict),
    ['log', 'log', 'log', 'log', 'allow'],
  );
  assert.deepEqual(simulate1[0].matched_rule_ids, ['side_effect-1-3']);
  assert.equal(simulate1[4].decision, 'no_match');
  for (const item of simulate1) {
    assert.notEqual(item.verdict, 'deny');
    assert.notEqual(item.verdict, 'confirm');
    assert.notEqual(item.decision, 'error');
  }

  // Runtime and audit for v1, including the written projection.
  assert.equal(runtime1.published?.version, 1);
  assert.equal(runtime1.published?.policyVersion, 'policy-v1');
  assert.equal(runtime1.published?.activationDigest, snapshot1.activationDigest);
  assert.equal(runtime1.projection.status, 'written');
  assert.equal(runtime1.projection.activationDigest, snapshot1.activationDigest);
  assert.equal(runtime1.projection.epoch, 1);
  assert.equal(runtime1.projection.policyVersion, 'policy-v1');
  assertAudit(audit1);

  // v2 is observably stricter.
  assert.equal(proposal2.status, 'pending');
  assert.equal(decision2.status, 'approved');
  assert.equal(decision2.publishedVersion, 2);
  assert.equal(version2.version, 2);
  assert.equal(version2.candidate.rules.length, 27);
  assert.ok(version2.candidate.rules.some((rule) => rule.id === V2_RULE_ID));
  const snapshot2 = version2.snapshot.activationSnapshot;
  assert.equal(snapshot2.project.projectConfigVersion, 'policy-v2');
  assert.equal(snapshot2.epoch, 2);
  assert.equal(runtimeIds(snapshot2).length, deterministicIds.length + 1);
  assert.ok(runtimeIds(snapshot2).includes(V2_RULE_ID));
  assert.equal(simulateV2.verdict, 'deny');
  assert.ok(simulateV2.matched_rule_ids.includes(V2_RULE_ID));

  // Rollback v3 restores the v1 candidate, enforcement, and behavior.
  assert.equal(restore.restoreFromVersion, 1);
  assert.equal(restore.baseVersion, 2);
  assert.equal(rollbackDecision.status, 'approved');
  assert.equal(rollbackDecision.publishedVersion, 3);
  assert.equal(version3.version, 3);
  assert.deepEqual(version3.candidate, version1.candidate);
  const snapshot3 = version3.snapshot.activationSnapshot;
  assert.equal(snapshot3.project.projectConfigVersion, 'policy-v3');
  assert.equal(snapshot3.epoch, 3);
  assertSameIds(runtimeIds(snapshot3), deterministicIds);
  assert.equal(runtimeIds(snapshot3).includes(V2_RULE_ID), false);
  assert.deepEqual(
    simulate3.map((item) => item.verdict),
    simulate1.map((item) => item.verdict),
  );
  assert.deepEqual(
    simulate3.map((item) => item.matched_rule_ids),
    simulate1.map((item) => item.matched_rule_ids),
  );

  // Final runtime and audit.
  assert.equal(runtime3.published?.version, 3);
  assert.equal(runtime3.published?.policyVersion, 'policy-v3');
  assert.equal(runtime3.published?.activationDigest, version3.snapshot.activationDigest);
  assert.equal(runtime3.projection.status, 'written');
  assert.equal(runtime3.projection.activationDigest, version3.snapshot.activationDigest);
  assert.equal(runtime3.projection.epoch, 3);
  assert.equal(runtime3.projection.policyVersion, 'policy-v3');
  assertAudit(audit3);
  assert.ok(audit3.items.filter((item) => item.kind === 'version_published').length >= 3);
}

async function assertProjection(workspace, version3) {
  const activation = JSON.parse(
    await readFile(path.join(workspace, '.pi', 'activation.json'), 'utf8'),
  );
  const projection = JSON.parse(
    await readFile(path.join(workspace, '.pi', 'amos.managed.json'), 'utf8'),
  );

  assert.equal(activation.format, 'amos-unified-rule-catalog');
  assert.equal(activation.project.projectId, version3.projectId);
  assert.equal(activation.project.workspace, workspace);
  assert.equal(activation.project.projectConfigVersion, 'policy-v3');
  assert.equal(activation.epoch, 3);
  assert.equal(activation.activationDigest, version3.snapshot.activationDigest);
  assertSameIds(
    runtimeIds(activation),
    runtimeIds(version3.snapshot.activationSnapshot),
  );

  assert.equal(projection.format, 'amos-managed-host-projection');
  assert.equal(projection.version, 2);
  assert.equal(projection.projectId, version3.projectId);
  assert.equal(projection.workspace, workspace);
  assert.equal(projection.policyVersion, 'policy-v3');
  assert.equal(projection.activationDigest, activation.activationDigest);
  assert.equal(projection.epoch, activation.epoch);
  assert.match(projection.configDigest, /^sha256:[a-f0-9]{64}$/);
  assert.equal(projection.activation?.snapshotPath, '.pi/activation.json');
  return projection.policyVersion;
}

function assertAudit(audit) {
  const kinds = audit.items.map((item) => item.kind);
  for (const kind of [
    'project_created',
    'proposal_created',
    'proposal_approved',
    'version_published',
  ]) {
    assert.ok(kinds.includes(kind), `audit is missing ${kind}`);
  }
}

function runtimeIds(snapshot) {
  return snapshot.enforcement.runtime.ruleRefs.map((ref) => ref.id);
}

function assertSameIds(actual, expected) {
  assert.deepEqual([...actual].sort(), [...expected].sort());
}

// ---------------------------------------------------------------------------
// Fixtures and HTTP helpers

function buildActions(workspace) {
  return [
    { tool: 'fs', operation: 'file_read', target: path.join(workspace, 'notes', 'readme.md') },
    { tool: 'fs', operation: 'file_stat', target: path.join(workspace, 'data', 'input.csv') },
    { tool: 'fs', operation: 'file_list', target: path.join(workspace, 'notes') },
    { tool: 'fs', operation: 'file_search', target: path.join(workspace, 'notes', 'guide.md') },
    { tool: 'memory', operation: 'memory_read', target: 'session-context' },
  ];
}

function buildV2DenyRule(template, workspace) {
  const { jevGuidance: _ignored, ...base } = template;
  return {
    ...base,
    id: V2_RULE_ID,
    dimension: 'filesystem',
    level: 0,
    expressivity: 'deterministic',
    predicate: [
      {
        op: 'op_in',
        args: { operations: ['file_read', 'file_stat', 'file_list', 'file_search'] },
      },
      { op: 'target_glob', args: { patterns: [`${workspace}/notes/**`] } },
    ],
    narrative:
      'Benchmark-only v2 rule: deny reads of the notes fixture to make rollback observable.',
    on_hit: 'deny',
    scope: 'project',
    ttl: null,
    owner: 'human',
    source: null,
    probe:
      'Benchmark fixture proving that v2 is stricter than v1 for a fixed in-workspace read.',
    policy_class: 'security',
    enforcement: 'runtime',
  };
}

async function httpCall(base, origin, method, apiPath, options = {}) {
  const headers = { Origin: origin };
  if (options.auth !== undefined) {
    headers.Cookie = options.auth.cookie;
    headers['X-CSRF-Token'] = options.auth.csrf;
  } else {
    if (options.cookie !== undefined) headers.Cookie = options.cookie;
    if (options.csrf !== undefined) headers['X-CSRF-Token'] = options.csrf;
  }
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';

  const response = await fetch(`${base}${apiPath}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    redirect: 'manual',
  });
  const text = await response.text();
  let body = null;
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { status: response.status, body, headers: response.headers };
}

function expectStatus(response, expected, label) {
  if (response.status !== expected) {
    const code =
      response.body !== null &&
      typeof response.body === 'object' &&
      typeof response.body.error?.code === 'string'
        ? response.body.error.code
        : `http_${response.status}`;
    throw new Error(`${label}:${code}`);
  }
  if (response.body === null || typeof response.body !== 'object') {
    throw new Error(`${label}:non_json_body`);
  }
}

function firstCookie(response) {
  const cookies = response.headers.getSetCookie();
  if (cookies.length === 0) throw new Error('session cookie missing');
  return cookies[0].split(';', 1)[0];
}

// ---------------------------------------------------------------------------
// Reporting and process helpers

function summarize(roundResults) {
  const succeeded = roundResults.filter((item) => item.ok === true);
  // A percentile over only the successful rounds is not the agreed workload.
  const complete = succeeded.length === roundResults.length;
  return {
    type: 'summary',
    rounds: roundResults.length,
    succeeded: succeeded.length,
    failed: roundResults.length - succeeded.length,
    unit: 'ms',
    method: 'nearest-rank',
    totalMs: complete ? percentiles(succeeded.map((item) => item.totalMs)) : null,
    loginVerifyMs: complete ? percentiles(succeeded.map((item) => item.loginVerifyMs)) : null,
    httpRequestsPerRound: EXPECTED_REQUESTS,
    verifierCallsPerRound: EXPECTED_VERIFY_CALLS,
  };
}

function percentiles(values) {
  if (values.length === 0) return null;
  return {
    p50: millis(nearestRank(values, 50)),
    p95: millis(nearestRank(values, 95)),
    min: millis(Math.min(...values)),
    max: millis(Math.max(...values)),
  };
}

function nearestRank(values, percentile) {
  const sorted = [...values].sort((left, right) => left - right);
  const rank = Math.ceil((percentile / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

function millis(value) {
  return Math.round(value * 1000) / 1000;
}

function measuredFailureFields(error) {
  return {
    ...(typeof error?.benchTotalMs === 'number' && { totalMs: millis(error.benchTotalMs) }),
    ...(typeof error?.benchVerifyMs === 'number' && { loginVerifyMs: millis(error.benchVerifyMs) }),
    ...(typeof error?.benchRequests === 'number' && { httpRequests: error.benchRequests }),
    ...(typeof error?.benchVerifierCalls === 'number' && { verifierCalls: error.benchVerifierCalls }),
  };
}

function publicError(error) {
  let text = error instanceof Error ? error.message : String(error);
  for (const [value, replacement] of [
    [workRoot, '<scratch>'],
    [scratch.path, '<scratch-base>'],
    [repoRoot, '<repo>'],
    [distDir, '<dist>'],
  ]) {
    if (typeof value === 'string' && value.length > 0) {
      text = text.split(value).join(replacement);
    }
  }
  text = text.replace(/\/round-[A-Za-z0-9]+/g, '/<round>');
  return text.slice(0, 240);
}

function scratchBase() {
  const bench = nonEmpty(process.env.BENCH_TMPDIR);
  if (bench !== null) return { path: path.resolve(bench), source: 'BENCH_TMPDIR' };
  const env = nonEmpty(process.env.TMPDIR);
  if (env !== null) return { path: path.resolve(env), source: 'TMPDIR' };
  return { path: tmpdir(), source: 'os.tmpdir()' };
}

function assertOutsideRepo(scratchPath) {
  const relative = path.relative(repoRoot, scratchPath);
  const inside =
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative));
  if (inside) fail('scratch base must be outside the repository checkout');
}

function roundsFromEnv() {
  const raw = process.env.AMOS_BENCH_ROUNDS;
  if (raw === undefined || raw === '') return DEFAULT_ROUNDS;
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    fail('AMOS_BENCH_ROUNDS must be a positive safe integer');
  }
  return Number(raw);
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}
