// Count committed source, including blank lines and comments; ignore working-tree changes.
import { execFileSync } from 'node:child_process';
import { posix } from 'node:path';

const git = (...args) => execFileSync('git', args, {
  cwd: new URL('../', import.meta.url), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
});
const commit = git('rev-parse', '--verify', '--end-of-options', `${process.argv[2] ?? 'HEAD'}^{commit}`).trim();
const files = git('ls-tree', '-rz', '--full-tree', '--name-only', commit).split('\0');
let source = 0;
let tests = 0;
for (const file of files) {
  if (!/\.(?:ts|tsx|js|jsx|mjs|cjs|vue|rs|css|html)$/.test(file)) continue;
  const text = git('cat-file', 'blob', `${commit}:${file}`);
  const lines = text.split(/\r\n|\n|\r/).length - (text === '' || /[\r\n]$/.test(text) ? 1 : 0);
  const isTest = /(?:^|\/)(?:tests|e2e|fixtures)\//.test(file)
    || /\.test\.|\.spec\.|test-support|test-helpers/.test(posix.basename(file));
  if (isTest) tests += lines;
  else source += lines;
}
console.log(JSON.stringify({ commit, source, tests, half: Math.floor(source / 2) }));
