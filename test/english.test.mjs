import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const cjk = /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Bopomofo}\u3000-\u303f\uff01-\uff60\uff65-\uffdc]/u;

async function files(dir) {
  const result = [];
  for (const item of await readdir(join(root, dir), { withFileTypes: true })) {
    const name = join(dir, item.name);
    if (item.isDirectory()) result.push(...await files(name));
    else if (item.isFile()) result.push(name);
  }
  return result;
}

test('source, CLI, tests, scripts, skills and the English README use no CJK characters', async () => {
  const tree = await Promise.all(['bin', 'src', 'skills', 'test', 'scripts'].map(files));
  const violations = [];
  for (const name of ['README.md', ...tree.flat()]) {
    const lines = (await readFile(join(root, name), 'utf8')).split('\n');
    // The language switcher names each translation in its own language.
    const allowed = line => name === 'README.md' && line.startsWith('[English](README.md) · ');
    lines.forEach((line, index) => { if (cjk.test(line) && !allowed(line)) violations.push(name + ':' + (index + 1)); });
  }
  assert.deepEqual(violations, [], 'CJK characters in:\n' + violations.join('\n'));
});
