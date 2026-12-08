import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const ROOT = process.cwd();

function read(path: string): string {
  return readFileSync(join(ROOT, path), 'utf8');
}

function parseJsonc(path: string): unknown {
  return JSON.parse(
    read(path)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1'),
  );
}

test('toolchain contract keeps Node 26, TS7 backend, TS5.9 web, and the vue-tsc wrapper', () => {
  const pkg = JSON.parse(read('package.json')) as {
    engines?: Record<string, string>;
    scripts?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const web = JSON.parse(read('web/package.json')) as {
    devDependencies?: Record<string, string>;
  };
  const ci = read('.github/workflows/ci.yml');

  assert.equal(pkg.engines?.node, '>=26.0.0');
  assert.match(pkg.devDependencies?.typescript ?? '', /^\^7/);
  assert.match(web.devDependencies?.typescript ?? '', /^~5\.9/);
  assert.ok(existsSync(join(ROOT, 'web/scripts/vue-tsc.mjs')));
  assert.match(ci, /node-version:\n\s+- 26/);
  assert.match(pkg.scripts?.build ?? '', /build:service/);
  assert.match(pkg.scripts?.build ?? '', /--workspace @amos\/console/);
  assert.match(pkg.scripts?.test ?? '', /@amos\/console/);
});

test('opencode config keeps the shell gate enabled, managed mode opt-in, and paths inside the repository', () => {
  const config = parseJsonc('opencode.jsonc') as {
    plugins?: Array<{ package?: string; options?: Record<string, unknown> }>;
  };
  const plugin = config.plugins?.[0];
  assert.equal(plugin?.package, './dist/adapters/opencode-v2');

  const options = plugin?.options ?? {};
  const gate = options.workflowGate as Record<string, unknown> | undefined;
  assert.equal(gate?.shellGate, true);
  assert.equal(gate?.enabled, false);
  assert.equal(gate?.guidance, true);
  assert.equal(gate?.completionReview, true);
  assert.equal(Object.hasOwn(options, 'mode'), false);

  assert.equal(typeof options.rulesPath, 'string');
  assert.equal(typeof options.schemaPath, 'string');
  assert.ok(existsSync(join(ROOT, String(options.rulesPath))));
  assert.ok(existsSync(join(ROOT, String(options.schemaPath))));
  assert.match(String(options.logPath).replace(/^\.\//, ''), /^spike\/logs\//);
});

test('fixture names are globally unique and every fixture has the neutral envelope', () => {
  const names = new Set<string>();
  const files = execFileSync('find', ['fixtures', '-name', '*.json', '-type', 'f'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean)
    .sort();

  for (const file of files) {
    const parsed = JSON.parse(read(file)) as unknown;
    assert.ok(Array.isArray(parsed) && parsed.length > 0, `${file} must be a non-empty array`);
    for (const item of parsed as Array<Record<string, unknown>>) {
      assert.equal(typeof item.name, 'string', `${file} fixture name must be a string`);
      const name = item.name as string;
      assert.ok(name.trim().length > 0, `${file} fixture name must not be blank`);
      assert.equal(names.has(name), false, `duplicate fixture name: ${name}`);
      names.add(name);
      assert.ok(Object.hasOwn(item, 'table'), `${file} ${name} is missing table`);
      assert.ok(Object.hasOwn(item, 'action'), `${file} ${name} is missing action`);
      assert.ok(Object.hasOwn(item, 'now'), `${file} ${name} is missing now`);
      assert.ok(Object.hasOwn(item, 'expect'), `${file} ${name} is missing expect`);
    }
  }
});

test('local harness state, Jev credentials, and raw observation logs are never tracked', () => {
  const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  const forbidden = [
    '.pi/amos.json',
    '.pi/amos.managed.json',
    '.pi/activation.json',
    'decision/jev.local.json',
  ];
  for (const file of tracked) {
    assert.equal(forbidden.includes(file), false, `local state must not be tracked: ${file}`);
    assert.equal(
      file.startsWith('spike/logs/') || file.startsWith('spike/examples/') || file.startsWith('spike/review/'),
      false,
      `raw observation output must not be tracked: ${file}`,
    );
  }
});

test('supervisor core stays unwired from adapters and execution modules', () => {
  const files = execFileSync('find', ['adapters', 'managed', 'host', 'review', 'workflow', '-name', '*.ts', '-type', 'f'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean);
  for (const file of files) {
    const text = read(file);
    assert.equal(
      /from\s+['"][^'"]*supervisor\//.test(text),
      false,
      `${file} must not import the process-local supervisor core`,
    );
  }
});

test('guidance pack citations point at files that exist', () => {
  const text = read('guidance/packs.ts');
  const sources = [...text.matchAll(/source:\s*'([^']+)'/g)].map((match) => match[1]);
  assert.ok(sources.length > 0);
  for (const source of sources) {
    const path = source.split(/\s+/)[0];
    assert.ok(
      existsSync(join(ROOT, path)),
      `guidance source does not resolve to a file: ${source}`,
    );
  }
});
