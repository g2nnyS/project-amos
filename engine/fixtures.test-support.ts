import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createSnapshotStore } from '../storage/snapshot.ts';

const SHIPPED_RULES_TABLE = 'constraints/rules.yaml';

export interface FixtureExpectation {
  verdict: string;
  matched_rule_ids: string[];
  error?: string;
}

export interface Fixture {
  name: string;
  table: unknown;
  action: unknown;
  now: string;
  expect: FixtureExpectation;
  session_workspace?: string;
}

export interface LocatedFixture extends Fixture {
  file: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function loadFixture(value: unknown, file: string, index: number): Fixture {
  const label = `${file}[${index}]`;
  if (!isRecord(value)) {
    throw new Error(`${label} must be an object`);
  }
  if (typeof value.name !== 'string' || value.name.trim().length === 0) {
    throw new Error(`${label}.name must be a non-empty string`);
  }
  if (typeof value.now !== 'string' || !Number.isFinite(Date.parse(value.now))) {
    throw new Error(`${label}.now must be a parseable ISO string`);
  }
  if (!('table' in value) || !('action' in value)) {
    throw new Error(`${label} must include table and action`);
  }
  if (!isRecord(value.expect)) {
    throw new Error(`${label}.expect must be an object`);
  }
  const expectation = value.expect;
  if (typeof expectation.verdict !== 'string') {
    throw new Error(`${label}.expect.verdict must be a string`);
  }
  if (
    !Array.isArray(expectation.matched_rule_ids) ||
    !expectation.matched_rule_ids.every((id) => typeof id === 'string')
  ) {
    throw new Error(`${label}.expect.matched_rule_ids must be a string array`);
  }
  if (expectation.error !== undefined && typeof expectation.error !== 'string') {
    throw new Error(`${label}.expect.error must be a string when present`);
  }
  if (
    value.session_workspace !== undefined &&
    (typeof value.session_workspace !== 'string' || value.session_workspace.length === 0)
  ) {
    throw new Error(`${label}.session_workspace must be a non-empty string when present`);
  }

  return {
    name: value.name,
    table: value.table,
    action: value.action,
    now: value.now,
    expect: {
      verdict: expectation.verdict,
      matched_rule_ids: expectation.matched_rule_ids,
      ...(expectation.error === undefined ? {} : { error: expectation.error }),
    },
    ...(value.session_workspace === undefined
      ? {}
      : { session_workspace: value.session_workspace as string }),
  };
}

export function loadFixtures(): LocatedFixture[] {
  const fixturesDirectory = join(process.cwd(), 'fixtures');
  const files = readdirSync(fixturesDirectory)
    .filter((file) => file.endsWith('.json'))
    .sort();

  assert.ok(files.length > 0, 'fixtures directory must contain JSON files');

  const shippedTables = new Map<string, unknown>();
  const fixtures: LocatedFixture[] = [];
  for (const file of files) {
    const parsed = JSON.parse(
      readFileSync(join(fixturesDirectory, file), 'utf8'),
    ) as unknown;
    assert.ok(Array.isArray(parsed), `${file} must contain a fixture array`);
    assert.ok(parsed.length > 0, `${file} must contain at least one fixture`);
    parsed.forEach((entry, index) => {
      const fixture = loadFixture(entry, file, index);
      let table = fixture.table;
      if (table === SHIPPED_RULES_TABLE) {
        const sessionWorkspace = fixture.session_workspace;
        assert.ok(
          sessionWorkspace,
          `${file}[${index}].session_workspace is required for ${SHIPPED_RULES_TABLE}`,
        );
        if (!shippedTables.has(sessionWorkspace)) {
          const loaded = createSnapshotStore().load(
            join(process.cwd(), SHIPPED_RULES_TABLE),
            join(process.cwd(), 'constraints', 'schema.json'),
            { sessionWorkspace },
          );
          assert.equal(loaded.error, null, `${file}[${index}] shipped rules must load`);
          assert.ok(loaded.snapshot, `${file}[${index}] shipped rules snapshot must exist`);
          shippedTables.set(sessionWorkspace, loaded.snapshot.table);
        }
        table = shippedTables.get(sessionWorkspace);
      }
      fixtures.push({ ...fixture, table, file });
    });
  }
  return fixtures;
}
