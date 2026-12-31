#!/usr/bin/env node
/**
 * Repository instruction audit.
 *
 * This is a deterministic documentation gate, not a prose style checker. It
 * keeps the agent-facing instruction set small, indexed, and linked to files
 * and package scripts that actually exist. Run it from the repository root:
 *
 *   npm run check:instructions
 *
 * It intentionally does not run as part of `npm test`: the audit validates the
 * repository's final documentation state, while ablation worktrees may
 * deliberately carry historical instruction variants.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const ROOT = process.cwd();
const AGENTS_PATH = join(ROOT, 'AGENTS.md');
const DOCS_DIR = join(ROOT, 'docs');
const DOCS_INDEX = join(DOCS_DIR, 'README.md');
const MAX_AGENTS_BYTES = 6_000;
const DUPLICATE_PROTOCOL_TAGS = [
  'master_coordination_loop',
  'execution_protocol',
  'verification_efficiency_protocol',
  'pragmatic_optimism_protocol',
  'affirmative_ownership_protocol',
  'deliverable_hygiene_and_scope_protocol',
];
const FORBIDDEN_ROOT_REPORTS = [
  'ACTUAL_STATE_REALITY_CHECK.md',
  'ENGINE_LAYER_COMPLETION.md',
  'GIT_OPERATION_LOG.md',
  'JEVGUIDANCE_COMPLETE.md',
  'JEV_GUIDANCE_RULES_COMPLETE.md',
  'SUBAGENT_TASK_PHASE1A.md',
  'SUBAGENT_TASK_PHASE1_COMPLETE.md',
  'decision-engine-enhancement.md',
];
const STATUSES = new Set(['current', 'historical', 'human']);

const failures: string[] = [];

function fail(message: string): void {
  failures.push(message);
}

function read(path: string): string {
  return readFileSync(path, 'utf8');
}

function listMarkdown(dir: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listMarkdown(full));
    else if (entry.isFile() && entry.name.endsWith('.md')) files.push(full);
  }
  return files.sort();
}

/** Remove fenced code blocks so examples are not treated as live links. */
function withoutFences(text: string): string {
  return text.replace(/^```[\s\S]*?^```/gm, '');
}

function markdownLinks(text: string): string[] {
  const links: string[] = [];
  const pattern = /!?\[[^\]]*\]\(([^)]+)\)/g;
  for (const match of withoutFences(text).matchAll(pattern)) {
    const target = match[1].trim().split(/\s+/)[0];
    links.push(target);
  }
  return links;
}

function isExternal(link: string): boolean {
  return (
    link.startsWith('http://') ||
    link.startsWith('https://') ||
    link.startsWith('mailto:') ||
    link.startsWith('#') ||
    link === ''
  );
}

function checkLinks(file: string): void {
  const text = read(file);
  for (const raw of markdownLinks(text)) {
    if (isExternal(raw)) continue;
    const target = raw.split('#')[0];
    if (target === '' || target === '...') continue;
    const resolved = resolve(dirname(file), target);
    if (!resolved.startsWith(ROOT + sep) && resolved !== ROOT) {
      fail(`${relative(ROOT, file)} links outside the repository: ${raw}`);
      continue;
    }
    if (!existsSync(resolved)) {
      fail(`${relative(ROOT, file)} has a broken link: ${raw}`);
    }
  }
}

function checkAgents(): void {
  if (!existsSync(AGENTS_PATH)) {
    fail('AGENTS.md is missing');
    return;
  }
  const text = read(AGENTS_PATH);
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_AGENTS_BYTES) {
    fail(`AGENTS.md is ${bytes} bytes; limit is ${MAX_AGENTS_BYTES}`);
  }
  for (const tag of DUPLICATE_PROTOCOL_TAGS) {
    const count = text.split(`<${tag}>`).length - 1;
    if (count > 1) fail(`AGENTS.md repeats <${tag}> ${count} times`);
  }
  if (!text.includes('docs/README.md')) {
    fail('AGENTS.md must point agents at docs/README.md for current specifications');
  }
}

interface IndexedDoc {
  readonly path: string;
  readonly status: string;
}

function checkDocsIndex(): void {
  if (!existsSync(DOCS_INDEX)) {
    fail('docs/README.md index is missing');
    return;
  }
  const indexText = read(DOCS_INDEX);
  const indexed = new Map<string, IndexedDoc>();
  for (const line of indexText.split('\n')) {
    if (!line.trimStart().startsWith('|')) continue;
    const match = line.match(/\[[^\]]+\]\(([^)]+)\)\s*\|\s*(current|historical|human)\b/);
    if (!match) continue;
    const target = match[1].split('#')[0];
    const resolved = resolve(DOCS_DIR, target);
    const rel = relative(ROOT, resolved);
    if (indexed.has(rel)) fail(`docs/README.md lists ${rel} more than once`);
    if (!existsSync(resolved)) {
      fail(`docs/README.md lists missing file: ${target}`);
      continue;
    }
    indexed.set(rel, { path: rel, status: match[2] });
  }

  for (const file of listMarkdown(DOCS_DIR)) {
    const rel = relative(ROOT, file);
    if (rel === 'docs/README.md') continue;
    const entry = indexed.get(rel);
    if (!entry) {
      fail(`${rel} is not listed in docs/README.md`);
      continue;
    }
    if (!STATUSES.has(entry.status)) continue;
    const firstLines = read(file).split('\n').slice(0, 6).join('\n');
    if (entry.status === 'historical' && !/\*\*Historical\*\*|historical record/i.test(firstLines)) {
      fail(`${rel} is indexed as historical but has no Historical banner`);
    }
  }
}

interface PackageJson {
  readonly scripts?: Record<string, string>;
  readonly engines?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
}

function checkCommandReferences(files: readonly string[], pkg: PackageJson): void {
  const scripts = pkg.scripts ?? {};
  const builtins = new Set(['audit', 'ci', 'install', 'run', 'test']);
  for (const file of files) {
    if (!existsSync(file)) continue;
    const text = withoutFences(read(file));
    for (const match of text.matchAll(/`npm (run )?([a-zA-Z0-9:@._-]+)/g)) {
      const [, run, name] = match;
      // `npm audit` is built in, but `npm run audit` needs an actual script.
      if (!run && builtins.has(name)) continue;
      if (!Object.hasOwn(scripts, name)) {
        fail(`${relative(ROOT, file)} references missing npm script: ${name}`);
      }
    }
  }
}

function parseJsonc(path: string): unknown {
  const raw = read(path)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
  return JSON.parse(raw);
}

function checkGuidanceSources(): void {
  const path = join(ROOT, 'guidance', 'packs.ts');
  if (!existsSync(path)) {
    fail('guidance/packs.ts is missing');
    return;
  }
  const sources = [...read(path).matchAll(/source:\s*'([^']+)'/g)].map((match) => match[1]);
  if (sources.length === 0) fail('guidance/packs.ts has no citations');
  for (const source of sources) {
    const target = source.split(/\s+/)[0];
    if (!existsSync(join(ROOT, target))) {
      fail(`guidance source does not resolve to a file: ${source}`);
    }
  }
}

function checkConfig(pkg: PackageJson): void {
  const opencodePath = join(ROOT, 'opencode.jsonc');
  if (!existsSync(opencodePath)) {
    fail('opencode.jsonc is missing');
  } else {
    const config = parseJsonc(opencodePath) as {
      plugins?: Array<{ package?: string; options?: Record<string, unknown> }>;
    };
    const plugin = config.plugins?.[0];
    if (!plugin || plugin.package !== './dist/adapters/opencode-v2') {
      fail('opencode.jsonc must load the compiled opencode-v2 adapter');
    }
    const options = plugin?.options ?? {};
    const gate = options.workflowGate as Record<string, unknown> | undefined;
    if (gate?.shellGate !== true) fail('opencode.jsonc workflowGate.shellGate must stay enabled');
    if (gate?.enabled !== false) fail('opencode.jsonc workflowGate.enabled must stay false by default');
    if (typeof options.rulesPath !== 'string' || !existsSync(join(ROOT, options.rulesPath))) {
      fail('opencode.jsonc rulesPath must point at an existing file');
    }
    if (typeof options.schemaPath !== 'string' || !existsSync(join(ROOT, options.schemaPath))) {
      fail('opencode.jsonc schemaPath must point at an existing file');
    }
    if (
      typeof options.logPath !== 'string' ||
      !options.logPath.replace(/^\.\//, '').startsWith('spike/logs/')
    ) {
      fail('opencode.jsonc logPath must stay under the ignored spike/logs directory');
    }
    if (Object.hasOwn(options, 'mode')) {
      fail('opencode.jsonc must not set a silent adapter mode');
    }
  }

  if (pkg.engines?.node !== '>=26.0.0') {
    fail('package.json engines.node must be >=26.0.0');
  }
  if (!pkg.scripts?.test?.includes('@amos/console')) {
    fail('npm test must include the @amos/console workspace');
  }
  if (!pkg.scripts?.['check:instructions']?.includes('instruction-audit')) {
    fail('package.json must define check:instructions');
  }
  if (!pkg.devDependencies?.typescript?.startsWith('^7')) {
    fail('backend TypeScript must stay on the TS7 line');
  }
  if (!existsSync(join(ROOT, 'web', 'scripts', 'vue-tsc.mjs'))) {
    fail('web/scripts/vue-tsc.mjs is missing');
  }
  const webPkg = JSON.parse(read(join(ROOT, 'web', 'package.json'))) as PackageJson;
  if (!webPkg.devDependencies?.typescript?.startsWith('~5.9')) {
    fail('web TypeScript must stay on the TS5.9 line');
  }

  const ciPath = join(ROOT, '.github', 'workflows', 'ci.yml');
  if (!existsSync(ciPath)) {
    fail('.github/workflows/ci.yml is missing');
  } else {
    const ci = read(ciPath);
    for (const required of [
      'node-version:\n          - 26',
      'npm run typecheck',
      'npm test',
      'npm run check:gate',
      'npm run check:instructions',
    ]) {
      if (!ci.includes(required)) fail(`CI is missing required step or setting: ${required}`);
    }
  }

  const workflow = join(ROOT, '.github', 'workflows', 'ci.yml');
  if (existsSync(workflow) && !read(workflow).includes('check:instructions')) {
    fail('CI must run check:instructions');
  }
}

function main(): void {
  checkAgents();

  for (const name of FORBIDDEN_ROOT_REPORTS) {
    if (existsSync(join(ROOT, name))) {
      fail(`${name} is a stale completion/verification report; delete it instead of keeping it in the root`);
    }
  }

  checkDocsIndex();

  const markdownFiles = [
    join(ROOT, 'AGENTS.md'),
    join(ROOT, 'README.md'),
    join(ROOT, 'README.zh-CN.md'),
    join(ROOT, 'CONTRIBUTING.md'),
    ...listMarkdown(DOCS_DIR),
  ];
  for (const file of markdownFiles) checkLinks(file);

  const pkg = JSON.parse(read(join(ROOT, 'package.json'))) as PackageJson;
  checkCommandReferences(markdownFiles, pkg);
  checkGuidanceSources();
  checkConfig(pkg);

  if (failures.length > 0) {
    process.stderr.write(`instruction audit: ${failures.length} failure(s)\n`);
    for (const failure of failures) process.stderr.write(`FAIL ${failure}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write('instruction audit: ok\n');
}

main();
