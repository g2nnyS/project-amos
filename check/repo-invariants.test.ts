import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parse as parseYaml } from 'yaml';

const ROOT = process.cwd();
const NON_BACKEND_DIRS = new Set([
  'constraints',
  'dist',
  'docs',
  'fixtures',
  'node_modules',
  'release',
  'scripts',
  'spike',
  'src-tauri',
  'web',
]);

const FORBIDDEN_TEST_RUNNERS = ['tsx', 'ts-node', 'vitest', 'jest', 'bun'];
const FROZEN_OPERATORS = [
  'op_in',
  'target_glob',
  'target_outside_glob',
  'url_query_key_in',
  'target_scheme_in',
  'target_host_in',
  'target_host_not_in',
];
const PEM_KEY_PATTERN = new RegExp(
  `${'-----BEGIN '}(?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----`,
);

function listFiles(dir: string, exts: readonly string[]): string[] {
  const full = join(ROOT, dir);
  if (!existsSync(full)) return [];
  return readdirSync(full, { recursive: true })
    .map((entry) => String(entry))
    .filter((entry) => exts.some((ext) => entry.endsWith(ext)))
    .sort();
}

function backendDirs(): string[] {
  return readdirSync(ROOT, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        !entry.name.startsWith('.') &&
        !NON_BACKEND_DIRS.has(entry.name),
    )
    .map((entry) => entry.name)
    .sort();
}

test('all backend TypeScript and test directories are registered in tsconfig and package.json', () => {
  const tsconfig = JSON.parse(
    readFileSync(join(ROOT, 'tsconfig.json'), 'utf8'),
  ) as { include?: string[] };
  const pkg = JSON.parse(
    readFileSync(join(ROOT, 'package.json'), 'utf8'),
  ) as {
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };

  const includes = new Set(tsconfig.include ?? []);
  const testScript = pkg.scripts?.test ?? '';

  for (const dir of backendDirs()) {
    const tsFiles = listFiles(dir, ['.ts']);
    if (tsFiles.length > 0) {
      assert.ok(
        includes.has(`${dir}/**/*.ts`),
        `backend directory ${dir}/ must be included in tsconfig.json`,
      );
    }
    const testFiles = tsFiles.filter((file) => file.endsWith('.test.ts'));
    if (testFiles.length > 0) {
      assert.ok(
        testScript.includes(`dist/${dir}/`),
        `backend test directory ${dir}/ must be wired into package.json scripts.test`,
      );
    }
  }

  const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
  for (const runner of FORBIDDEN_TEST_RUNNERS) {
    assert.equal(
      Object.hasOwn(allDeps, runner),
      false,
      `third-party TS test runner ${runner} is forbidden`,
    );
  }
});

test('backend relative imports keep explicit .ts or .json extensions', () => {
  const importRe = /(?:from|import)\s+['"](\.[^'"]+)['"]/g;
  for (const dir of backendDirs()) {
    for (const rel of listFiles(dir, ['.ts'])) {
      const text = readFileSync(join(ROOT, dir, rel), 'utf8');
      for (const match of text.matchAll(importRe)) {
        const spec = match[1];
        assert.ok(
          spec.endsWith('.ts') || spec.endsWith('.json'),
          `${dir}/${rel} relative import "${spec}" must end with .ts or .json`,
        );
      }
    }
  }
});

test('engine production modules remain pure with no filesystem, network, env, or wall-clock I/O', () => {
  const forbidden = [
    /['"]node:(?:fs|http|https|net|dgram|child_process|os|worker_threads)['"]/,
    /\bfetch\s*\(/,
    /\bDate\.now\s*\(/,
    /\bprocess\.env\b/,
  ];
  for (const rel of listFiles('engine', ['.ts'])) {
    if (rel.includes('.test')) continue;
    const text = readFileSync(join(ROOT, 'engine', rel), 'utf8');
    for (const pattern of forbidden) {
      assert.equal(
        pattern.test(text),
        false,
        `engine/${rel} violated purity rule (${pattern})`,
      );
    }
  }
});

test('strict production modules remain memory-only with no shell, network, MCP, or native fs writes', () => {
  const forbidden = [
    /['"]node:(?:fs|child_process|http|https|net)['"]/,
    /\bfetch\s*\(/,
    /@modelcontextprotocol\//,
  ];
  for (const rel of listFiles('strict', ['.ts'])) {
    if (rel.includes('.test')) continue;
    const text = readFileSync(join(ROOT, 'strict', rel), 'utf8');
    for (const pattern of forbidden) {
      assert.equal(
        pattern.test(text),
        false,
        `strict/${rel} violated memory-only boundary (${pattern})`,
      );
    }
  }
});

test('web/src never runtime-imports backend modules or Node built-ins', () => {
  const lineRe = /^\s*import\s+(?!type\b)(?:[^'"]*\s+from\s+)?['"]([^'"]+)['"]/;
  for (const rel of listFiles('web/src', ['.ts', '.vue'])) {
    const text = readFileSync(join(ROOT, 'web/src', rel), 'utf8');
    for (const line of text.split('\n')) {
      const match = line.match(lineRe);
      if (!match) continue;
      const spec = match[1];
      assert.equal(
        spec.startsWith('node:'),
        false,
        `web/src/${rel} cannot import Node module "${spec}"`,
      );
      if (spec.startsWith('../../..')) {
        assert.fail(
          `web/src/${rel} cannot runtime-import backend module "${spec}"; use "import type"`,
        );
      }
    }
  }
});

test('constraints schema, shipped rules, and shipped-rules fixtures preserve closed vocabulary and coverage', () => {
  const schema = JSON.parse(
    readFileSync(join(ROOT, 'constraints', 'schema.json'), 'utf8'),
  ) as {
    definitions: {
      predicate: { properties: { op: { enum: string[] } } };
      rule: { properties: { on_hit: { enum: string[] } } };
    };
  };
  assert.deepEqual(
    schema.definitions.predicate.properties.op.enum,
    FROZEN_OPERATORS,
  );
  assert.deepEqual(schema.definitions.rule.properties.on_hit.enum, [
    'deny',
    'confirm',
    'log',
  ]);

  const rules = parseYaml(
    readFileSync(join(ROOT, 'constraints', 'rules.yaml'), 'utf8'),
  ) as Array<Record<string, unknown>>;
  const fixtures = JSON.parse(
    readFileSync(join(ROOT, 'fixtures', 'shipped-rules.json'), 'utf8'),
  ) as Array<{ expect: { matched_rule_ids: string[]; verdict: string } }>;

  const covered = new Set(fixtures.flatMap((item) => item.expect.matched_rule_ids));
  const verdicts = new Set(fixtures.map((item) => item.expect.verdict));
  assert.ok(verdicts.has('log') || verdicts.has('allow'));
  assert.ok(verdicts.has('deny'));

  for (const rule of rules) {
    if (rule.expressivity === 'deterministic') {
      assert.ok(
        Array.isArray(rule.predicate) && rule.predicate.length > 0,
        `${String(rule.id)} deterministic rule must declare non-empty predicate`,
      );
      assert.ok(
        covered.has(String(rule.id)),
        `deterministic shipped rule "${String(rule.id)}" must be covered in fixtures/shipped-rules.json`,
      );
    } else {
      assert.equal(rule.expressivity, 'advisory_only');
      assert.equal(rule.predicate, null);
      assert.equal(rule.enforcement, 'advisory');
    }
  }
});

test('release version is valid semver and consistent across manifests', () => {
  const readJsonVersion = (rel: string): unknown =>
    (JSON.parse(readFileSync(join(ROOT, rel), 'utf8')) as { version?: unknown }).version;

  const version = readJsonVersion('package.json');
  assert.equal(typeof version, 'string');
  assert.match(
    version as string,
    /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/,
    'root package.json version must be valid semver',
  );
  assert.equal(readJsonVersion('web/package.json'), version);
  assert.equal(readJsonVersion('src-tauri/tauri.conf.json'), version);

  const escaped = String(version).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const cargoToml = readFileSync(join(ROOT, 'src-tauri', 'Cargo.toml'), 'utf8');
  assert.match(
    cargoToml,
    new RegExp(`^version = "${escaped}"$`, 'm'),
    'src-tauri/Cargo.toml version must match package.json',
  );

  const lock = JSON.parse(
    readFileSync(join(ROOT, 'package-lock.json'), 'utf8'),
  ) as {
    version?: unknown;
    packages?: Record<string, { version?: unknown }>;
  };
  assert.equal(lock.version, version);
  assert.equal(lock.packages?.['']?.version, version);
  assert.equal(lock.packages?.web?.version, version);
});

test('no generated artifacts, local secrets, or private keys are tracked or embedded', () => {
  if (existsSync(join(ROOT, '.git'))) {
    const tracked = execFileSync('git', ['ls-files'], {
      cwd: ROOT,
      encoding: 'utf8',
    })
      .split('\n')
      .filter(Boolean);
    for (const file of tracked) {
      assert.equal(
        file.startsWith('dist/') || file.startsWith('web/.test-dist/'),
        false,
        `build output must not be tracked: ${file}`,
      );
      assert.equal(
        file === 'decision/jev.local.json' ||
          file.endsWith('.token') ||
          file.endsWith('.sqlite') ||
          file === '.pi/activation.json' ||
          file === '.pi/amos.managed.json' ||
          file.startsWith('.pi/runtime.'),
        false,
        `sensitive or generated host artifact must not be tracked: ${file}`,
      );
    }
  }

  for (const rel of listFiles('fixtures', ['.json'])) {
    const text = readFileSync(join(ROOT, 'fixtures', rel), 'utf8');
    assert.equal(
      PEM_KEY_PATTERN.test(text),
      false,
      `fixtures/${rel} must not contain PEM private key blocks`,
    );
  }
});
