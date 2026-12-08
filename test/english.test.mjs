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

test('the registry entry matches the package name and version', async () => {
  const { readFile } = await import('node:fs/promises');
  const read = async name => JSON.parse(await readFile(new URL('../' + name, import.meta.url), 'utf8'));
  const [pkg, server] = [await read('package.json'), await read('server.json')];
  assert.equal(server.name, pkg.mcpName, 'Set "name" in server.json to "mcpName" from package.json.');
  assert.equal(server.version, pkg.version, 'Set "version" in server.json to the package.json version.');
  assert.deepEqual(server.packages.map(p => [p.identifier, p.version]), [[pkg.name, pkg.version]],
    'Set the package entry in server.json to the package.json name and version.');
  assert.ok(server.description.length <= 100, 'The registry allows at most 100 characters in "description".');
});
