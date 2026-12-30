import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { discoverObservationLogPaths } from './observation-sources.ts';

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'amos-observation-sources-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(path: string, body: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, body);
}

test('discovers the OpenCode plugin logPath from the repository config', (t) => {
  const root = tempDir(t);
  write(
    join(root, 'opencode.jsonc'),
    JSON.stringify({
      plugins: [
        {
          package: './dist/adapters/opencode-v2',
          options: { logPath: './spike/logs/opencode.jsonl' },
        },
      ],
    }),
  );
  write(join(root, 'spike/logs/opencode.jsonl'), '{}\n');

  assert.deepEqual(discoverObservationLogPaths({ rootDir: root }), [
    join(root, 'spike/logs/opencode.jsonl'),
  ]);
});

test('discovers the Pi logPath from .pi/amos.json in root and workspace', (t) => {
  const root = tempDir(t);
  const workspace = tempDir(t);
  write(join(root, '.pi/amos.json'), JSON.stringify({ logPath: './spike/logs/pi.jsonl' }));
  write(join(root, 'spike/logs/pi.jsonl'), '{}\n');
  write(join(workspace, '.pi/amos.json'), JSON.stringify({ logPath: './logs/pi.jsonl' }));
  write(join(workspace, 'logs/pi.jsonl'), '{}\n');

  assert.deepEqual(
    discoverObservationLogPaths({ rootDir: root, workspace }),
    [join(root, 'spike/logs/pi.jsonl'), join(workspace, 'logs/pi.jsonl')],
  );
});

test('skips missing, malformed, symlinked and non-Amos candidates without throwing', (t) => {
  const root = tempDir(t);
  // Malformed JSON config.
  write(join(root, 'opencode.jsonc'), '{ not json');
  // Non-Amos plugin entry.
  write(
    join(root, 'opencode.json'),
    JSON.stringify({ plugins: [{ package: 'other-plugin', options: { logPath: './x' } }] }),
  );
  // A valid entry whose log path does not exist yet.
  write(join(root, '.pi/amos.json'), JSON.stringify({ logPath: './missing.jsonl' }));
  // A symlinked log file must not be read.
  const target = join(root, 'real.jsonl');
  write(target, '{}\n');
  symlinkSync(target, join(root, 'link.jsonl'));
  write(
    join(root, 'opencode.jsonc'),
    JSON.stringify({
      plugins: [
        { package: './dist/adapters/opencode-v2', options: { logPath: './link.jsonl' } },
      ],
    }),
  );

  assert.deepEqual(discoverObservationLogPaths({ rootDir: root, workspace: root }), []);
});

test('deduplicates identical resolved paths across sources', (t) => {
  const root = tempDir(t);
  write(
    join(root, 'opencode.jsonc'),
    JSON.stringify({
      plugins: [
        { package: './dist/adapters/opencode-v2', options: { logPath: './logs/shared.jsonl' } },
        { package: './dist/adapters/opencode-v2', options: { logPath: 'logs/shared.jsonl' } },
      ],
    }),
  );
  write(join(root, '.pi/amos.json'), JSON.stringify({ logPath: './logs/shared.jsonl' }));
  write(join(root, 'logs/shared.jsonl'), '{}\n');

  assert.deepEqual(discoverObservationLogPaths({ rootDir: root, workspace: root }), [
    join(root, 'logs/shared.jsonl'),
  ]);
});
