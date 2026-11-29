import { test } from 'node:test';
import assert from 'node:assert/strict';

import { evaluateWithMatches } from './engine.ts';
import { isRecord, loadFixtures } from './fixtures.test-support.ts';

const FIXTURES = loadFixtures();
const NAMES = new Set(FIXTURES.map((fixture) => fixture.name));

test('fixture names are unique across all fixture files', () => {
  assert.equal(NAMES.size, FIXTURES.length);
});

test('all seven frozen predicate ops have fixture coverage', () => {
  const ops = new Set<string>();
  for (const fixture of FIXTURES) {
    if (fixture.expect.error !== undefined || !Array.isArray(fixture.table)) {
      continue;
    }
    for (const rule of fixture.table) {
      if (!isRecord(rule) || !Array.isArray(rule.predicate)) {
        continue;
      }
      for (const predicate of rule.predicate) {
        if (isRecord(predicate) && typeof predicate.op === 'string') {
          ops.add(predicate.op);
        }
      }
    }
  }

  assert.deepEqual([...ops].sort(), [
    'op_in',
    'target_glob',
    'target_host_in',
    'target_host_not_in',
    'target_outside_glob',
    'target_scheme_in',
    'url_query_key_in',
  ]);
});

for (const fixture of FIXTURES) {
  test(`${fixture.file}: ${fixture.name}`, () => {
    assert.deepEqual(
      evaluateWithMatches(fixture.action, fixture.table, Date.parse(fixture.now)),
      fixture.expect,
    );
  });
}
