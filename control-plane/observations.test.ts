import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { ObservationLogs } from './observations.ts';

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'amos-observations-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function line(index: number): string {
  return JSON.stringify({
    schema_version: 2,
    ts: `2026-12-01T00:00:${String(index).padStart(2, '0')}.000Z`,
    action: { tool: 'read', operation: 'file_read', target: `/workspace/file-${index}.md` },
    matched_rule_ids: [],
    matched_rules: [],
    verdict: 'allow',
    decision: 'no_match',
    snapshot_digest: 'sha256:' + 'a'.repeat(64),
    mode: 'log-only',
  });
}

test('reads the newest bounded tail of a large log and drops the partial leading line', async (t) => {
  const dir = tempDir(t);
  const path = join(dir, 'audit.jsonl');
  const lines = Array.from({ length: 40 }, (_, index) => line(index));
  writeFileSync(path, `${lines.join('\n')}\n`);

  const observations = new ObservationLogs({
    paths: [path],
    maxBytesPerFile: Buffer.byteLength(lines[30]!) + 100,
    maxLinesPerFile: 5000,
  });
  const report = await observations.read();
  assert.equal(report.available, true);
  assert.equal(report.sources[0]?.truncated, true);
  assert.equal(report.sources[0]?.error, null);

  const ts = report.queue?.records.map((record) => record.ts) ?? [];
  assert.ok(ts.includes('2026-12-01T00:00:39.000Z'), 'newest record must be kept');
  assert.equal(ts.includes('2026-12-01T00:00:00.000Z'), false, 'oldest record must be dropped');
  assert.ok(ts.length > 0 && ts.length < 40);
  // Tail reading must not manufacture malformed records from a split line.
  assert.equal(report.queue?.records.some((record) => record.malformed), false);
});

test('reports unavailable when no log paths are configured and unreadable sources stay explicit', async (t) => {
  const empty = new ObservationLogs({ paths: [] });
  assert.deepEqual(await empty.read(), { available: false, sources: [], queue: null });

  const dir = tempDir(t);
  const missing = join(dir, 'missing.jsonl');
  const observations = new ObservationLogs({ paths: [missing] });
  const report = await observations.read();
  assert.equal(report.available, true);
  assert.equal(report.sources[0]?.error, 'unreadable');
  assert.equal(report.queue?.records.length, 0);
});
