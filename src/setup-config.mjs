import { randomUUID } from 'node:crypto';
import { chmod, link, lstat, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import jsonc from 'jsonc-parser';

const { applyEdits, createScanner, getNodeValue, modify, parseTree, SyntaxKind } = jsonc;
export const registrationName = 'lineworks-mcp-preview';
const serverPath = ['mcpServers', registrationName];

function objectProperty(object, name, file) {
  const properties = object.children.filter(property => property.children[0].value === name);
  if (properties.length > 1) throw new Error(`Duplicate ${name} in ${file}. Resolve it before setup.`);
  return properties[0]?.children[1];
}

function requireObject(node, name, file) {
  if (node && node.type !== 'object') throw new Error(`${name} in ${file} must be an object.`);
}

function setValue(source, location, value) {
  // Insert first so that existing trailing comments stay alongside their original properties.
  return applyEdits(source, modify(source, location, value, { getInsertionIndex: () => 0 }));
}

function updateArgs(source, argsNode, args, file) {
  if (!argsNode) return setValue(source, [...serverPath, 'args'], args);
  if (argsNode.type !== 'array' || argsNode.children.some(node => node.type !== 'string')) {
    throw new Error(`${registrationName}.args in ${file} must be a list of strings.`);
  }
  const items = argsNode.children;
  // Drop surplus values and separators only. Preserve comments and the original trailing comma.
  if (items.length > args.length) {
    const lastKept = items[args.length - 1];
    const lastRemoved = items.at(-1);
    const start = lastKept.offset + lastKept.length;
    const scanner = createScanner(source.slice(start, lastRemoved.offset + lastRemoved.length), true);
    const edits = [];
    for (let token = scanner.scan(); token !== SyntaxKind.EOF; token = scanner.scan()) {
      edits.push({ offset: start + scanner.getTokenOffset(), length: scanner.getTokenLength(), content: '' });
    }
    source = applyEdits(source, edits);
  }
  for (const [index, arg] of args.entries()) {
    if (items[index]?.value !== arg) source = setValue(source, [...serverPath, 'args', index], arg);
  }
  return source;
}

function updatedConfig(original, entry, file, allowJsonc) {
  if (original === undefined) return JSON.stringify({ mcpServers: { [registrationName]: entry } }, null, 2) + '\n';
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
  let source = original.slice(bom.length);
  const errors = [];
  const root = parseTree(source, errors, { allowTrailingComma: allowJsonc, disallowComments: !allowJsonc });
  if (errors.length || !root) throw new Error(`Cannot parse ${file} at offset ${errors[0]?.offset ?? 0}. Correct the file before setup.`);
  requireObject(root, 'The root', file);
  const servers = objectProperty(root, 'mcpServers', file);
  requireObject(servers, 'mcpServers', file);
  const existing = servers && objectProperty(servers, registrationName, file);
  requireObject(existing, serverPath.join('.'), file);
  if (!existing) return bom + setValue(source, serverPath, entry);

  const old = getNodeValue(existing);
  if (['url', 'serverUrl', 'httpUrl'].some(key => Object.hasOwn(old, key)) ||
      (old.type !== undefined && old.type !== 'stdio') || (old.transport !== undefined && old.transport !== 'stdio')) {
    throw new Error(`A different transport already uses ${serverPath.join('.')} in ${file}. Inspect the existing entry before setup.`);
  }
  if (!Array.isArray(old.args) || old.args[0] !== entry.args[0] ||
      typeof old.command !== 'string' || path.basename(old.command) !== 'node') {
    throw new Error(`A different registration already uses ${registrationName} in ${file}. Inspect the existing entry before setup.`);
  }
  const commandNode = objectProperty(existing, 'command', file);
  const argsNode = objectProperty(existing, 'args', file);
  // Edit the array first, while its offsets still refer to this text.
  source = updateArgs(source, argsNode, entry.args, file);
  if (commandNode?.value !== entry.command) source = setValue(source, [...serverPath, 'command'], entry.command);
  return bom + source;
}

export async function configureFile(file, entry, { dryRun, allowJsonc = false }) {
  let target = file;
  let original;
  let mode = 0o600;
  const existing = await lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) {
    target = await realpath(file);
    const info = await stat(target);
    if (!info.isFile()) throw new Error(`Expected a configuration file at ${file}.`);
    mode = info.mode & 0o777;
    original = await readFile(target);
  }
  const source = original && new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(original);
  const next = updatedConfig(source, entry, file, allowJsonc);
  if (next === source) return `Already configured in ${file}.`;
  if (dryRun) return `Would ${existing ? 'back up and update' : 'create'} ${file}\n${serverPath.join('.')} = ${JSON.stringify(entry)}`;

  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const id = randomUUID();
  const temporary = `${target}.${id}.tmp`;
  const backup = `${target}.${id}.bak`;
  try {
    if (existing) {
      await writeFile(temporary, next, { flag: 'wx', mode });
      await chmod(temporary, mode);
      if (!(await readFile(target)).equals(original)) throw new Error(`${file} changed during setup. Run setup again.`);
      await writeFile(backup, original, { flag: 'wx', mode: 0o600 });
      await rename(temporary, target);
    } else {
      // Do not overwrite a settings file created since the initial read.
      await writeFile(temporary, next, { flag: 'wx', mode });
      await link(temporary, target);
    }
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  return `Configured ${registrationName} in ${file}.${existing ? ` Backup: ${backup}` : ''}`;
}
