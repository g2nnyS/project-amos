import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { posix } from 'node:path';
import test from 'node:test';

import { ReviewError } from './errors.ts';
import {
  MAX_REVIEW_REQUEST_BYTES,
  OUTSIDE_WORKSPACE,
  buildReviewProjection,
  classifyProjectedTarget,
  classifyScopeItem,
  isReviewProjection,
  targetWithinPrefix,
} from './projection.ts';
import {
  makeFrame,
  makeProjectionInput,
} from './test-support.ts';

const HOME = posix.normalize(homedir()).replace(/\/+$/, '');

function isErrorCode(code: string) {
  return (error: unknown): boolean =>
    error instanceof ReviewError && error.code === code;
}

test('projection emits a workspace-relative path and excludes sensitive payloads', () => {
  const projection = buildReviewProjection(makeProjectionInput());
  const serialized = JSON.stringify(projection);

  assert.equal(projection.target, 'src/a.ts');
  assert.ok(!serialized.includes('/ws'));
  assert.ok(!serialized.includes('/ws/src/a.ts'));
  assert.ok(!serialized.includes('deployment token'));
  assert.ok(!serialized.includes('Authorization'));
  assert.ok(!serialized.includes('Bearer'));
  assert.equal(projection.requirementText, undefined);
  assert.match(projection.requirementDigest ?? '', /^sha256:[a-f0-9]{64}$/);
  assert.ok(Buffer.byteLength(serialized, 'utf8') <= MAX_REVIEW_REQUEST_BYTES);
});

test('projection rejects unknown content, command, and secret fields without echoing them', () => {
  for (const extra of [
    { content: 'file body' },
    { oldText: 'before', newText: 'after' },
    { query: 'search secret' },
    { command: 'rm -rf /' },
    { environment: { TOKEN: 'secret-value' } },
  ]) {
    const input = { ...makeProjectionInput(), ...extra };
    assert.throws(
      () => buildReviewProjection(input),
      (error: unknown) => {
        assert.ok(error instanceof ReviewError);
        assert.equal(error.code, 'invalid_input');
        assert.ok(!error.message.includes('secret-value'));
        assert.ok(!error.message.includes('rm -rf'));
        assert.ok(!error.message.includes('file body'));
        return true;
      },
    );
  }
});

test('projection rejects missing fields, bad digests, and non-absolute workspaces', () => {
  const { attemptId: _omitted, ...missing } = makeProjectionInput();
  assert.throws(() => buildReviewProjection(missing), isErrorCode('invalid_input'));

  assert.throws(
    () => buildReviewProjection(makeProjectionInput({ requestDigest: 'sha256:xyz' })),
    isErrorCode('invalid_input'),
  );
  assert.throws(
    () => buildReviewProjection(makeProjectionInput({ workspace: 'relative/ws' })),
    isErrorCode('invalid_input'),
  );
  assert.throws(
    () => buildReviewProjection(makeProjectionInput({ epoch: Number.NaN })),
    isErrorCode('invalid_input'),
  );
  assert.throws(
    () =>
      buildReviewProjection(
        makeProjectionInput({
          action: { tool: '/etc/passwd', operation: 'read', target: 'a.ts' },
        }),
      ),
    isErrorCode('invalid_input'),
  );
  assert.throws(
    () =>
      buildReviewProjection(
        makeProjectionInput({
          action: { tool: 'read', operation: 'cat /etc/passwd', target: 'a.ts' },
        }),
      ),
    isErrorCode('invalid_input'),
  );
  assert.throws(
    () =>
      buildReviewProjection(
        makeProjectionInput({ questionVersion: '/etc/passwd' }),
      ),
    isErrorCode('invalid_input'),
  );
  assert.throws(
    () =>
      buildReviewProjection(
        makeProjectionInput({
          action: { tool: 'edit', operation: 'write', target: 'a.ts', content: 'x' },
        } as unknown as Parameters<typeof makeProjectionInput>[0]),
      ),
    isErrorCode('invalid_input'),
  );
});

test('outside targets become a fixed placeholder and never an absolute path', () => {
  const absolute = buildReviewProjection(
    makeProjectionInput({
      action: { tool: 'read', operation: 'read', target: '/etc/passwd' },
    }),
  );
  assert.equal(absolute.target, OUTSIDE_WORKSPACE);
  assert.ok(!JSON.stringify(absolute).includes('/etc/passwd'));

  const escaping = buildReviewProjection(
    makeProjectionInput({
      action: { tool: 'read', operation: 'read', target: '../secrets.txt' },
    }),
  );
  assert.equal(escaping.target, OUTSIDE_WORKSPACE);
  assert.ok(!JSON.stringify(escaping).includes('../secrets.txt'));

  const windows = buildReviewProjection(
    makeProjectionInput({
      action: { tool: 'read', operation: 'read', target: 'C:\\Users\\secret.txt' },
    }),
  );
  assert.equal(windows.target, OUTSIDE_WORKSPACE);
  assert.ok(!JSON.stringify(windows).includes('C:\\Users'));
});

test('target egress denied nulls the target regardless of its value', () => {
  const projection = buildReviewProjection(
    makeProjectionInput({ targetEgress: 'denied' }),
  );
  assert.equal(projection.target, null);
  assert.ok(!JSON.stringify(projection).includes('src/a.ts'));
});

test('requirement text requires source, frame egress, and policy egress to all allow', () => {
  const deniedByPolicy = buildReviewProjection(
    makeProjectionInput({
      requirement: makeFrame({ egress: 'allowed' }),
      requirementEgress: 'denied',
    }),
  );
  assert.equal(deniedByPolicy.requirementText, undefined);
  assert.ok(!JSON.stringify(deniedByPolicy).includes('deployment token'));

  const deniedByFrame = buildReviewProjection(
    makeProjectionInput({
      requirement: makeFrame({ egress: 'denied' }),
      requirementEgress: 'allowed',
    }),
  );
  assert.equal(deniedByFrame.requirementText, undefined);

  const delegated = buildReviewProjection(
    makeProjectionInput({
      requirement: makeFrame({
        frame_id: 'rf_delegated',
        source: 'delegated',
        delegator: 'agent_a',
        root_frame_id: 'rf_root',
        egress: 'allowed',
      }),
      requirementEgress: 'allowed',
    }),
  );
  assert.equal(delegated.requirementText, undefined);
  assert.ok(!JSON.stringify(delegated).includes('deployment token'));

  const allowed = buildReviewProjection(
    makeProjectionInput({
      requirement: makeFrame({ egress: 'allowed' }),
      requirementEgress: 'allowed',
    }),
  );
  assert.equal(allowed.requirementText, 'Please update /ws/src/a.ts using the deployment token');

  if (HOME !== '/') {
    const redacted = buildReviewProjection(
      makeProjectionInput({
        requirement: makeFrame({
          egress: 'allowed',
          text: `Please edit ${HOME}/.ssh/config for this connection`,
        }),
        requirementEgress: 'allowed',
      }),
    );
    assert.match(redacted.requirementText ?? '', /~\/\.ssh\/config/);
    assert.equal(redacted.requirementText?.includes(HOME), false);
  }
});

test('oversized projections are rejected instead of truncated', () => {
  const ruleIds = Array.from(
    { length: 120 },
    (_value, index) => `rule_${index}_${'x'.repeat(100)}`,
  );
  assert.throws(
    () => buildReviewProjection(makeProjectionInput({ matchedRuleIds: ruleIds })),
    isErrorCode('oversized'),
  );
});

test('projection and its rule list are frozen', () => {
  const projection = buildReviewProjection(makeProjectionInput());
  assert.equal(Object.isFrozen(projection), true);
  assert.equal(Object.isFrozen(projection.matchedRuleIds), true);
  assert.equal(Reflect.set(projection, 'target', 'other.ts'), false);
  assert.equal(Reflect.set(projection.matchedRuleIds, '0', 'other'), false);
});

test('retry facts are optional, copied and frozen, and survive JSON transport', () => {
  const context = { priorFailures: 1, lastFailureCode: 'timeout' as const, elapsedTimeMs: 725 };
  const projected = buildReviewProjection(makeProjectionInput({ attemptContext: context }));
  context.priorFailures = 4;
  assert.equal(projected.attemptContext?.priorFailures, 1);
  assert.ok(Object.isFrozen(projected.attemptContext));
  assert.ok(isReviewProjection(JSON.parse(JSON.stringify(projected))));
  assert.ok(!Object.hasOwn(buildReviewProjection(makeProjectionInput()), 'attemptContext'));
});

test('both projection boundaries reject malformed retry facts and arbitrary text', () => {
  const first = buildReviewProjection(makeProjectionInput());
  const valid = { priorFailures: 1, lastFailureCode: 'other', elapsedTimeMs: 0 };
  for (const attemptContext of [
    undefined, null, {}, [], { ...valid, message: 'raw tool failure' },
    { ...valid, lastFailureCode: 'raw tool failure' }, { ...valid, elapsedTimeMs: -1 },
    { ...valid, elapsedTimeMs: 86_400_001 }, { ...valid, priorFailures: 0 },
    { ...valid, priorFailures: 256 }, { ...valid, priorFailures: 1.5 },
  ]) {
    assert.throws(() => buildReviewProjection({ ...makeProjectionInput(), attemptContext }),
      isErrorCode('invalid_input'));
    assert.equal(isReviewProjection({ ...first, attemptContext }), false);
  }
});

function controlledInput(target: string, targetEgress: 'controlled-outside' | 'workspace-relative' | 'denied' = 'controlled-outside') {
  return makeProjectionInput({
    action: { tool: 'read', operation: 'read', target },
    targetEgress,
  });
}

test('controlled-outside projects canonical /tmp children and hides everything else', () => {
  const child = buildReviewProjection(controlledInput('/tmp/amos-scratch/report.txt'));
  assert.equal(child.target, '/tmp/amos-scratch/report.txt');
  assert.ok(isReviewProjection(JSON.parse(JSON.stringify(child))));

  for (const target of [
    '/tmp',
    '/tmp/',
    '/tmp/../etc/passwd',
    '/etc/passwd',
    '/var/tmp/other',
    '/tmp-ish/file',
    HOME === '/' ? '/.ssh/config' : `${HOME}/.ssh/id_rsa`,
    HOME === '/' ? '/tmp/x' : `${HOME}/.ssh/config.d/../../secret`,
  ]) {
    const projection = buildReviewProjection(controlledInput(target));
    assert.equal(projection.target, OUTSIDE_WORKSPACE, target);
    assert.ok(!JSON.stringify(projection).includes(target));
  }

  // Lexical normalization keeps these inside the admitted root.
  assert.equal(
    buildReviewProjection(controlledInput('/tmp//double')).target,
    '/tmp/double',
  );
  assert.equal(
    buildReviewProjection(controlledInput('/tmp/a/../b')).target,
    '/tmp/b',
  );

  const relative = buildReviewProjection(controlledInput('src/a.ts'));
  assert.equal(relative.target, 'src/a.ts');

  const narrow = buildReviewProjection(controlledInput('/tmp/amos-scratch/a', 'workspace-relative'));
  assert.equal(narrow.target, OUTSIDE_WORKSPACE);
});

test('only the current account SSH config entries are presented', () => {
  if (HOME === '/') return;
  const config = buildReviewProjection(controlledInput(`${HOME}/.ssh/config`));
  assert.equal(config.target, '~/.ssh/config');
  assert.ok(!JSON.stringify(config).includes(HOME));
  assert.ok(isReviewProjection(JSON.parse(JSON.stringify(config))));

  const entry = buildReviewProjection(
    controlledInput(`${HOME}/.ssh/config.d/work.conf`),
  );
  assert.equal(entry.target, '~/.ssh/config.d/work.conf');
  assert.ok(!JSON.stringify(entry).includes(HOME));

  const nested = buildReviewProjection(
    controlledInput(`${HOME}/.ssh/config.d/work dir/配置 1.conf`),
  );
  assert.equal(nested.target, '~/.ssh/config.d/work dir/配置 1.conf');
  assert.ok(isReviewProjection(JSON.parse(JSON.stringify(nested))));

  for (const target of [
    `${HOME}/.ssh/id_rsa`,
    `${HOME}/.ssh`,
    `${HOME}/.ssh/config.d`,
    `${HOME}/.ssh/config.d/../id_rsa`,
    `${HOME}/.ssh/config.d/`,
    `${HOME}-other/.ssh/config`,
    `${HOME}-other/.ssh/config.d/entry`,
    `${HOME}/.sshx/config`,
  ]) {
    assert.equal(
      buildReviewProjection(controlledInput(target)).target,
      OUTSIDE_WORKSPACE,
      target,
    );
  }
});

test('a home under /tmp keeps the SSH alias rather than the /tmp spelling', () => {
  const previousHome = process.env.HOME;
  try {
    process.env.HOME = '/tmp/amos-fake-home';
    assert.equal(
      buildReviewProjection(controlledInput('/tmp/amos-fake-home/.ssh/config')).target,
      '~/.ssh/config',
    );
    assert.equal(
      buildReviewProjection(
        controlledInput('/tmp/amos-fake-home/.ssh/config.d/work dir/a.conf'),
      ).target,
      '~/.ssh/config.d/work dir/a.conf',
    );
    assert.equal(
      buildReviewProjection(controlledInput('/tmp/amos-fake-home/notes.txt')).target,
      OUTSIDE_WORKSPACE,
    );
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
});

test('ambiguous relative, home-expansion and Windows spellings never reach the wire', () => {
  for (const target of [
    '~/secret',
    '~other/secret',
    '~',
    'C:secret',
    'C:\\Users\\secret.txt',
    'C:/Users/secret.txt',
    '\\\\server\\share\\secret',
    'src\\a.ts',
    '//server/share',
  ]) {
    const projection = buildReviewProjection(controlledInput(target));
    assert.equal(projection.target, OUTSIDE_WORKSPACE, target);
    assert.ok(!JSON.stringify(projection).includes(target));
  }

  assert.throws(
    () => buildReviewProjection(controlledInput('/tmp/amos\u0001work/a.ts')),
    isErrorCode('invalid_input'),
  );
  assert.throws(
    () => buildReviewProjection(controlledInput('/tmp/amos\u007fwork/a.ts')),
    isErrorCode('invalid_input'),
  );
});

test('the projection validator admits only the closed target shapes', () => {
  const base = buildReviewProjection(controlledInput('/tmp/amos-work/a.ts'));
  const round = JSON.parse(JSON.stringify(base));
  assert.ok(isReviewProjection(round));

  assert.ok(isReviewProjection({ ...round, target: '.' }));
  assert.ok(isReviewProjection({ ...round, target: OUTSIDE_WORKSPACE }));
  assert.ok(isReviewProjection({ ...round, target: '~/.ssh/config' }));
  assert.ok(isReviewProjection({ ...round, target: '~/.ssh/config.d/work.conf' }));
  assert.ok(
    isReviewProjection({
      ...round,
      target: '~/.ssh/config.d/work dir/配置 1.conf',
    }),
  );

  for (const target of [
    '/etc/passwd',
    '/tmp',
    '/tmp/../etc/passwd',
    '/tmp//double',
    '/home/other/.ssh/config',
    '~/.ssh/id_rsa',
    '~/.ssh',
    '~/.ssh/config.d/',
    '~/.ssh/config.d/../config',
    '~/notes',
    '~other/notes',
    '../escape',
    'a/../b',
    'C:\\Users\\secret.txt',
    'C:/Users/secret.txt',
    'src\\a.ts',
    'src/a\u0001b',
    `${OUTSIDE_WORKSPACE}/x`,
  ]) {
    assert.equal(isReviewProjection({ ...round, target }), false, target);
  }

  const padded = {
    ...round,
    matchedRuleIds: Array.from(
      { length: 128 },
      (_value, index) => `rule_${index}_${'x'.repeat(64)}`,
    ),
  };
  assert.equal(isReviewProjection(padded), false);
  assert.ok(
    Buffer.byteLength(JSON.stringify(padded), 'utf8') > MAX_REVIEW_REQUEST_BYTES,
  );
});

test('target and scope classification stays canonical and closed', () => {
  assert.deepEqual(classifyProjectedTarget('src/a.ts'), {
    kind: 'workspace',
    path: 'src/a.ts',
  });
  assert.deepEqual(classifyProjectedTarget('.'), {
    kind: 'workspace',
    path: '.',
  });
  assert.deepEqual(classifyProjectedTarget('/tmp/a/b'), {
    kind: 'tmp',
    path: '/tmp/a/b',
  });
  assert.deepEqual(classifyProjectedTarget('~/.ssh/config'), {
    kind: 'ssh',
    path: '~/.ssh/config',
  });
  assert.deepEqual(
    classifyProjectedTarget('~/.ssh/config.d/work dir/配置 1.conf'),
    { kind: 'ssh', path: '~/.ssh/config.d/work dir/配置 1.conf' },
  );
  for (const target of [
    OUTSIDE_WORKSPACE,
    '',
    '/tmp',
    '/tmp/..',
    '/etc/passwd',
    '~/',
    '~/x',
    '~/.ssh',
    '~/.ssh/config.d',
    '~/.ssh/config.d/../config',
    '../x',
    'a/../b',
    'src\\a.ts',
    'C:\\x',
    'C:/x',
  ]) {
    assert.equal(classifyProjectedTarget(target), null, target);
  }

  assert.deepEqual(classifyScopeItem('./src'), {
    kind: 'workspace',
    path: 'src',
  });
  assert.deepEqual(classifyScopeItem('src/'), { kind: 'workspace', path: 'src' });
  assert.deepEqual(classifyScopeItem('.'), { kind: 'workspace', path: '.' });
  assert.deepEqual(classifyScopeItem('/tmp'), { kind: 'tmp', path: '/tmp' });
  assert.deepEqual(classifyScopeItem('/tmp/'), { kind: 'tmp', path: '/tmp' });
  for (const ambiguous of ['.//tmp', '/etc/../tmp', '~/.ssh/../.ssh/config']) {
    assert.equal(classifyScopeItem(ambiguous), null);
  }
  assert.deepEqual(classifyScopeItem('/tmp/a'), {
    kind: 'tmp',
    path: '/tmp/a',
  });
  assert.deepEqual(classifyScopeItem('~/.ssh'), { kind: 'ssh', path: '~/.ssh' });
  assert.deepEqual(classifyScopeItem('~/.ssh/config.d'), {
    kind: 'ssh',
    path: '~/.ssh/config.d',
  });
  assert.deepEqual(classifyScopeItem('~/.ssh/config.d/'), {
    kind: 'ssh',
    path: '~/.ssh/config.d',
  });
  if (HOME !== '/') {
    assert.deepEqual(classifyScopeItem(`${HOME}/.ssh`), {
      kind: 'ssh',
      path: '~/.ssh',
    });
    assert.equal(classifyScopeItem(`${HOME}-other/.ssh`), null);
    assert.equal(classifyScopeItem(`${HOME}-other`), null);
  }
  for (const raw of [
    './',
    '././src',
    './~/x',
    '/etc/passwd',
    '/tmp/../etc',
    '~/../etc',
    '~other/x',
    '..',
    'a\\b',
    '',
    OUTSIDE_WORKSPACE,
  ]) {
    assert.equal(classifyScopeItem(raw), null, raw);
  }

  // Delimiter-aware prefixes: no widening across `src`/`srcx` or namespaces.
  const workspaceSrc = { kind: 'workspace', path: 'src' } as const;
  assert.equal(
    targetWithinPrefix({ kind: 'workspace', path: 'src' }, workspaceSrc),
    true,
  );
  assert.equal(
    targetWithinPrefix({ kind: 'workspace', path: 'src/a' }, workspaceSrc),
    true,
  );
  assert.equal(
    targetWithinPrefix({ kind: 'workspace', path: 'srcx/a' }, workspaceSrc),
    false,
  );
  assert.equal(
    targetWithinPrefix(
      { kind: 'tmp', path: '/tmp/a' },
      { kind: 'tmp', path: '/tmp' },
    ),
    true,
  );
  assert.equal(
    targetWithinPrefix(
      { kind: 'workspace', path: 'tmp/a' },
      { kind: 'tmp', path: '/tmp' },
    ),
    false,
  );
  assert.equal(
    targetWithinPrefix(
      { kind: 'ssh', path: '~/.ssh/config' },
      { kind: 'ssh', path: '~/.ssh' },
    ),
    true,
  );
  assert.equal(
    targetWithinPrefix(
      { kind: 'ssh', path: '~/.ssh/config' },
      { kind: 'ssh', path: '~/.ssh/config.d' },
    ),
    false,
  );
  // `.` keeps its old exact-root meaning.
  assert.equal(
    targetWithinPrefix(
      { kind: 'workspace', path: '.' },
      { kind: 'workspace', path: '.' },
    ),
    true,
  );
  assert.equal(
    targetWithinPrefix(
      { kind: 'workspace', path: 'src/a' },
      { kind: 'workspace', path: '.' },
    ),
    false,
  );
});
