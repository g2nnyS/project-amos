import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const ROOT = process.cwd();
const KERNEL_DIRS = [
  'activation',
  'engine',
  'decision',
  'review',
  'storage',
  'host',
  'managed',
] as const;
const ENV_FORBIDDEN_DIRS = [
  'decision',
  'review',
  'storage',
  'host',
  'managed',
] as const;
const IO_FORBIDDEN_DIRS = [
  'engine',
  'decision',
  'review',
  'host',
  'managed',
] as const;
const LIVE_PROBE_EXCEPTION = 'managed/live-probe.ts';
const FORBIDDEN_NODE_IO_MODULES = new Set([
  'node:http',
  'node:https',
  'node:net',
  'node:dgram',
  'node:child_process',
]);

const DEFAULT_ENV_RE = /\?\?\s*process\.env\b(?!\s*[.\[])/g;
const ENV_DECLARATION_RE =
  /\benv\s*:\s*NodeJS\.ProcessEnv\s*=\s*process\.env\b(?!\s*[.\[])/g;
const OPTION_NAMED_ENV_RE =
  /\bprocess\.env\[\s*[A-Za-z_$][\w$]*\s*\]/g;
const MANAGED_DEFAULT_ENV_RE =
  /\boptions\.env\s*\?\?\s*process\.env\b(?!\s*[.\[])/g;

type ForbiddenImportKind =
  | 'adapters'
  | 'control-plane'
  | 'product surface'
  | 'host SDK';

function listFiles(dir: string, exts: readonly string[]): string[] {
  const full = join(ROOT, dir);
  if (!existsSync(full)) return [];
  return readdirSync(full, { recursive: true })
    .map((entry) => String(entry))
    .filter((entry) => exts.some((ext) => entry.endsWith(ext)))
    .sort();
}

function productionFiles(dir: string): string[] {
  return listFiles(dir, ['.ts']).filter(
    (rel) => !rel.includes('.test.ts') && !rel.includes('.test-support.ts'),
  );
}

function importSpecifiers(text: string): string[] {
  const patterns = [
    /\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  const specifiers: string[] = [];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      specifiers.push(match[1]);
    }
  }
  return [...new Set(specifiers)];
}

function forbiddenImportKind(spec: string): ForbiddenImportKind | null {
  if (/(?:^|\/)adapters(?:\/|$)/.test(spec)) return 'adapters';
  if (/(?:^|\/)control-plane(?:\/|$)/.test(spec)) return 'control-plane';
  if (/(?:^|\/)(?:web|src-tauri)(?:\/|$)/.test(spec)) return 'product surface';
  if (spec.startsWith('@earendil-works/')) return 'host SDK';
  return null;
}

function stripAllowedEnvForms(line: string, patterns: readonly RegExp[]): string {
  let remaining = line;
  for (const pattern of patterns) {
    remaining = remaining.replace(pattern, '');
  }
  return remaining;
}

test('kernel production modules do not import adapters, control-plane, product surfaces, or the host SDK', () => {
  for (const dir of KERNEL_DIRS) {
    for (const rel of productionFiles(dir)) {
      const file = `${dir}/${rel}`;
      if (file === LIVE_PROBE_EXCEPTION) continue;
      const text = readFileSync(join(ROOT, file), 'utf8');
      for (const spec of importSpecifiers(text)) {
        const kind = forbiddenImportKind(spec);
        if (kind === null) continue;
        assert.fail(
          `${file} imports forbidden ${kind} module "${spec}"; the Core SDK kernel must stay independent of adapters, control-plane, web/, src-tauri/, and @earendil-works/* (only ${LIVE_PROBE_EXCEPTION} is the exempt live probe harness)`,
        );
      }
    }
  }
});

test('kernel production modules only read process.env through defaulted option injection', () => {
  for (const dir of ENV_FORBIDDEN_DIRS) {
    const managed = dir === 'managed';
    for (const rel of productionFiles(dir)) {
      const file = `${dir}/${rel}`;
      if (file === LIVE_PROBE_EXCEPTION) continue;
      const lines = readFileSync(join(ROOT, file), 'utf8').split('\n');
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        if (!/\bprocess\.env\b/.test(line)) continue;
        const remaining = managed
          ? stripAllowedEnvForms(line, [MANAGED_DEFAULT_ENV_RE])
          : stripAllowedEnvForms(line, [
              DEFAULT_ENV_RE,
              ENV_DECLARATION_RE,
              OPTION_NAMED_ENV_RE,
            ]);
        assert.equal(
          /\bprocess\.env\b/.test(remaining),
          false,
          managed
            ? `${file}:${index + 1} uses process.env outside the allowed "options.env ?? process.env" defaulted injection form`
            : `${file}:${index + 1} uses process.env in a non-injectable form; expected "x ?? process.env", "env: NodeJS.ProcessEnv = process.env", or an option-named process.env[name] lookup`,
        );
      }
    }
  }
});

test('kernel production modules do not import socket or child_process Node built-ins', () => {
  for (const dir of IO_FORBIDDEN_DIRS) {
    for (const rel of productionFiles(dir)) {
      const file = `${dir}/${rel}`;
      const text = readFileSync(join(ROOT, file), 'utf8');
      for (const spec of importSpecifiers(text)) {
        assert.equal(
          FORBIDDEN_NODE_IO_MODULES.has(spec),
          false,
          `${file} must not import "${spec}"; kernel modules may not open sockets or spawn child processes`,
        );
      }
    }
  }
});
