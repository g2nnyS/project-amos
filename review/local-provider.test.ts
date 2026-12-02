import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { posix } from 'node:path';
import { describe, it } from 'node:test';

import { LOCAL_REVIEWER_MODEL, createLocalReviewProvider, localReviewFacts } from './local-provider.ts';
import { OUTSIDE_WORKSPACE, buildReviewProjection } from './projection.ts';
import { makeProjectionInput } from './test-support.ts';
import type { LocalReviewPolicy } from './local-provider.ts';

const HOME = posix.normalize(homedir()).replace(/\/+$/, '');

const POLICY: LocalReviewPolicy = {
  allowedTools: ['write'],
  allowedOperations: ['file_write'],
  allowedTargets: ['src/approved'],
  deniedTargets: ['src/approved/secret'],
  risk: 0.1,
  confidence: 0.9,
};

const CONTROLLED_POLICY: LocalReviewPolicy = {
  ...POLICY,
  allowedTargets: [
    'src/approved',
    '/tmp/amos-work',
    '~/.ssh/config',
    '~/.ssh/config.d/known.conf',
  ],
  deniedTargets: ['src/approved/secret', '/tmp/amos-work/secret'],
};

function projection(target = '/ws/src/approved/a.ts') {
  return buildReviewProjection(
    makeProjectionInput({
      action: { tool: 'write', operation: 'file_write', target },
      targetEgress: 'workspace-relative',
    }),
  );
}

function controlledProjection(target: string) {
  return buildReviewProjection(
    makeProjectionInput({
      action: { tool: 'write', operation: 'file_write', target },
      targetEgress: 'controlled-outside',
    }),
  );
}

describe('local deterministic reviewer', () => {
  it('approves only an in-scope tool/operation/target', () => {
    const facts = localReviewFacts(POLICY, projection());
    assert.deepEqual(facts, {
      requirementMatch: 'match',
      withinScope: true,
      risk: 0.1,
      confidence: 0.9,
    });
  });

  it('denies a target outside the approved prefix or explicitly denied', () => {
    for (const target of ['/ws/src/other/a.ts', '/ws/src/approved/secret/a.ts']) {
      const facts = localReviewFacts(POLICY, projection(target));
      assert.equal(facts.withinScope, false);
      assert.equal(facts.requirementMatch, 'mismatch');
    }
  });

  it('denies an outside-workspace or suppressed target', () => {
    const outside = buildReviewProjection(
      makeProjectionInput({
        action: { tool: 'write', operation: 'file_write', target: '/outside/a.ts' },
        targetEgress: 'workspace-relative',
      }),
    );
    assert.equal(outside.target, '[outside-workspace]');
    assert.equal(localReviewFacts(POLICY, outside).withinScope, false);

    const suppressed = buildReviewProjection(
      makeProjectionInput({
        action: { tool: 'write', operation: 'file_write', target: '/ws/src/approved/a.ts' },
        targetEgress: 'denied',
      }),
    );
    assert.equal(suppressed.target, null);
    assert.equal(localReviewFacts(POLICY, suppressed).withinScope, false);
  });

  it('denies a disallowed tool or operation', () => {
    const otherTool = buildReviewProjection(
      makeProjectionInput({
        action: { tool: 'remove', operation: 'file_write', target: '/ws/src/approved/a.ts' },
        targetEgress: 'workspace-relative',
      }),
    );
    assert.equal(localReviewFacts(POLICY, otherTool).withinScope, false);

    const otherOperation = buildReviewProjection(
      makeProjectionInput({
        action: { tool: 'write', operation: 'file_delete', target: '/ws/src/approved/a.ts' },
        targetEgress: 'workspace-relative',
      }),
    );
    assert.equal(localReviewFacts(POLICY, otherOperation).withinScope, false);
  });

  it('exposes a real provider and rejects malformed policies', async () => {
    const provider = createLocalReviewProvider(POLICY);
    assert.equal(provider.model, LOCAL_REVIEWER_MODEL);
    const facts = await provider.review(
      {
        model: LOCAL_REVIEWER_MODEL,
        questionVersion: 'q',
        projection: projection(),
        timeoutMs: 1_000,
      },
      new AbortController().signal,
    );
    assert.equal((facts as { withinScope: boolean }).withinScope, true);
    assert.throws(() =>
      createLocalReviewProvider({
        ...POLICY,
        risk: 2,
      }),
    );
  });

  it('requires an explicit target entry for controlled external paths', () => {
    const tmp = controlledProjection('/tmp/amos-work/a.ts');
    assert.equal(tmp.target, '/tmp/amos-work/a.ts');

    // A workspace-only allow list never admits an external target.
    assert.equal(localReviewFacts(POLICY, tmp).withinScope, false);
    assert.equal(localReviewFacts(CONTROLLED_POLICY, tmp).withinScope, true);

    if (HOME === '/') return;
    const ssh = controlledProjection(`${HOME}/.ssh/config`);
    assert.equal(ssh.target, '~/.ssh/config');
    assert.equal(localReviewFacts(POLICY, ssh).withinScope, false);
    assert.equal(localReviewFacts(CONTROLLED_POLICY, ssh).withinScope, true);
  });

  it('matches controlled entries by form and exact entry, with deny overriding', () => {
    const allowedTmp = localReviewFacts(
      CONTROLLED_POLICY,
      controlledProjection('/tmp/amos-work/deep/a.ts'),
    );
    assert.equal(allowedTmp.withinScope, true);

    const deniedTmp = localReviewFacts(
      CONTROLLED_POLICY,
      controlledProjection('/tmp/amos-work/secret/a.ts'),
    );
    assert.equal(deniedTmp.withinScope, false);

    assert.equal(
      localReviewFacts(CONTROLLED_POLICY, controlledProjection('/tmp/amos-work2/a.ts'))
        .withinScope,
      false,
    );
    if (HOME === '/') return;

    assert.equal(
      localReviewFacts(
        CONTROLLED_POLICY,
        controlledProjection(`${HOME}/.ssh/config.d/known.conf`),
      ).withinScope,
      true,
    );
    assert.equal(
      localReviewFacts(
        CONTROLLED_POLICY,
        controlledProjection(`${HOME}/.ssh/config.d/other.conf`),
      ).withinScope,
      false,
    );
    assert.equal(
      localReviewFacts(
        { ...CONTROLLED_POLICY, allowedTargets: ['~/.ssh'] },
        controlledProjection(`${HOME}/.ssh/config.d/other.conf`),
      ).withinScope,
      true,
    );
    assert.equal(
      localReviewFacts(
        CONTROLLED_POLICY,
        controlledProjection(`${HOME}-other/.ssh/config`),
      ).withinScope,
      false,
    );
  });

  it('denies a suppressed or outside placeholder target', () => {
    const suppressed = buildReviewProjection(
      makeProjectionInput({
        action: { tool: 'write', operation: 'file_write', target: '/tmp/amos-work/a.ts' },
        targetEgress: 'denied',
      }),
    );
    assert.equal(suppressed.target, null);
    assert.equal(localReviewFacts(CONTROLLED_POLICY, suppressed).withinScope, false);

    const unknown = buildReviewProjection(
      makeProjectionInput({
        action: { tool: 'write', operation: 'file_write', target: '/etc/passwd' },
        targetEgress: 'controlled-outside',
      }),
    );
    assert.equal(unknown.target, OUTSIDE_WORKSPACE);
    assert.equal(localReviewFacts(CONTROLLED_POLICY, unknown).withinScope, false);
  });

  it('rejects policy target entries that are not closed forms', () => {
    for (const entry of [
      '/etc/passwd',
      '/tmp/../etc/passwd',
      '~other/.ssh/config',
      '~/notes',
      'a/../b',
      'C:\\Windows\\system.ini',
      'src\\approved',
      '[outside-workspace]',
    ]) {
      assert.throws(
        () => createLocalReviewProvider({ ...POLICY, allowedTargets: [entry] }),
        `allowedTargets ${entry}`,
      );
      assert.throws(
        () => createLocalReviewProvider({ ...POLICY, deniedTargets: [entry] }),
        `deniedTargets ${entry}`,
      );
    }
  });
});
