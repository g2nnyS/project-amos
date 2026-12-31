import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

// Guards for the Core SDK boundary declared in docs/delivery-layers.md. These
// are self-checks: they keep the boundary test above from silently passing
// after a regex change, and they keep the doc and the test from drifting apart.

const ROOT = process.cwd();

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8');
}

const SOURCE = read('check/core-boundary.test.ts');

function exportedPatterns(): RegExp[] {
  const names = [...SOURCE.matchAll(/^const ([A-Z_]+_RE) =/gm)].map(
    (match) => match[1],
  );
  assert.ok(names.length > 0, 'core-boundary must declare named RegExp patterns');
  return names.map((name) => {
    const start = SOURCE.indexOf(`const ${name} =`) + `const ${name} =`.length;
    const end = SOURCE.indexOf('/g;', start) + 2;
    assert.ok(end > start, `pattern ${name} is not a terminated RegExp literal`);
    const body = SOURCE.slice(start, end).replace(/\s*\n\s*/g, '').trim();
    const match = /^\/(.*)\/([a-z]*)$/s.exec(body);
    assert.ok(match !== null, `pattern ${name} is not a RegExp literal`);
    return new RegExp(match[1], match[2]);
  });
}

function untouched(line: string): string {
  return exportedPatterns().reduce(
    (rest, pattern) => rest.replace(pattern, ''),
    line,
  );
}

test('every allowed process.env form is genuinely allowed by the boundary patterns', () => {
  const samples = [
    'const environment = options.env ?? process.env;',
    'const environment = options.env ?? process.env,',
    'env: NodeJS.ProcessEnv = process.env,',
    'const key = process.env[apiKeyEnv];',
  ];
  for (const sample of samples) {
    assert.equal(
      /\bprocess\.env\b/.test(untouched(sample)),
      false,
      `allowed form "${sample}" is not matched by any allowed pattern`,
    );
  }
});

test('hardcoded process.env reads are rejected by the kernel patterns', () => {
  const rejected = [
    'const token = process.env.AMOS_TOKEN;',
    'if (process.env.HOME) {}',
    'const x = process.env;',
  ];
  for (const sample of rejected) {
    assert.equal(
      /\bprocess\.env\b/.test(untouched(sample)),
      true,
      `hardcoded read "${sample}" was accepted by the allowed patterns`,
    );
  }
});

test('the delivery-layers specification points at the boundary test that enforces it', () => {
  const doc = read('docs/delivery-layers.md');
  assert.match(doc, /check\/core-boundary\.test\.ts/);
});
