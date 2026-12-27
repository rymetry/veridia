import {expect, test} from 'vitest';
import {spawnSync} from 'node:child_process';
import {chmod, mkdir, mkdtemp, readdir, readFile, stat, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createArtifactStore} from '../src/artifact-store.ts';
import {nodeFileOps, type FileOps} from '../src/file-ops.ts';
import {managedPath, openArtifactStore} from '../src/index.ts';

const bytes = (text: string) => Buffer.from(text);
const [a, b, c] = [managedPath('qa/features/a.yaml'), managedPath('qa/features/b.yaml'), managedPath('qa/decisions/c.yaml')];
async function workspace(ops: Partial<FileOps> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'store-'));
  await mkdir(join(root, 'qa/features'), {recursive: true});
  await writeFile(join(root, a), 'old a'); await writeFile(join(root, b), 'old b');
  return {root, store: await createArtifactStore(root, {...nodeFileOps, ...ops}), text: (path: string) => readFile(join(root, path), 'utf8')};
}
const half: FileOps['writeNew'] = async (path, content, mode) => { await nodeFileOps.writeNew(path, content.subarray(0, 1), mode); throw new Error('ENOSPC'); };
let calls = 0;
const second = <T extends unknown[]>(real: (...args: T) => Promise<void>) => { calls = 0; return async (...args: T) => { if (++calls === 2) throw new Error('EPERM'); await real(...args); }; };

test.each<[string, Partial<FileOps>, string[], string]>([
  ['partial temporary file', {writeNew: half}, [], 'old a'],
  ['rename', {rename: async () => { throw new Error('EPERM'); }}, [], 'old a'],
  ['second rename', {rename: second(nodeFileOps.rename)}, [a], 'new a'],
])('%s failure keeps whole files and leaves no temporary file', async (_, fault, applied, expected) => {
  const {root, store, text} = await workspace(fault);
  const basis = [await store.read(a), await store.read(b)];
  await expect(store.apply({basis, writes: [{path: a, bytes: bytes('new a')}, {path: b, bytes: bytes('new b')}]})).rejects.toMatchObject({code: 'WRITE_FAILED', details: {applied, leftovers: []}});
  expect([await text(a), await text(b)]).toEqual([expected, 'old b']);
  expect(await readdir(join(root, 'qa/features'))).toEqual(['a.yaml', 'b.yaml']);
});
test('a failed cleanup does not hide the cause and does not stop the other removals', async () => {
  const {root, store} = await workspace({rename: async () => { throw new Error('EPERM'); }, remove: second(nodeFileOps.remove)});
  const basis = [await store.read(a), await store.read(b)];
  const error = await store.apply({basis, writes: basis.map(({path}) => ({path, bytes: bytes('x')}))}).catch((e: unknown) => e);
  expect(error).toMatchObject({code: 'WRITE_FAILED', details: {applied: [], leftovers: [expect.stringContaining('.veridia-tmp-')]}});
  expect((await readdir(join(root, 'qa/features'))).length).toBe(3);
});
test('a changed basis that is not written stops the write', async () => {
  const {root, store} = await workspace();
  const basis = [await store.read(a), await store.read(c)];
  await writeFile(join(root, a), 'edited');
  await expect(store.apply({basis, writes: [{path: c, bytes: bytes('approved')}]})).rejects.toMatchObject({code: 'WORKSPACE_CONFLICT', details: {path: a}});
  expect(await readdir(join(root, 'qa'))).toEqual(['features']);
});
test('an edit made while temporary files are written stops the write', async () => {
  let root = '';
  const w = await workspace({writeNew: async (...args) => { await nodeFileOps.writeNew(...args); await writeFile(join(root, a), 'edited'); }});
  root = w.root;
  await expect(w.store.apply({basis: [await w.store.read(a)], writes: [{path: a, bytes: bytes('new')}]})).rejects.toMatchObject({code: 'WORKSPACE_CONFLICT'});
  expect(await w.text(a)).toBe('edited');
});
test('missing parent directories are created, and links are refused', async () => {
  const {root, store, text} = await workspace();
  await store.apply({basis: [await store.read(c)], writes: [{path: c, bytes: bytes('new')}]});
  expect(await text(c)).toBe('new');
  await symlink(tmpdir(), join(root, 'qa/questions'), 'junction');
  await expect(store.read(managedPath('qa/questions/q.yaml'))).rejects.toMatchObject({code: 'WORKSPACE_CONFLICT', details: {path: 'qa/questions'}});
});
test('a file added to a listed directory stops the write', async () => {
  const {root, store} = await workspace();
  const basis = [await store.list(managedPath('qa/features')), await store.read(c)];
  await writeFile(join(root, 'qa/features/new.yaml'), '');
  await expect(store.apply({basis, writes: [{path: c, bytes: bytes('approved')}]})).rejects.toMatchObject({code: 'WORKSPACE_CONFLICT', details: {path: 'qa/features'}});
});
test('the temporary file is in the directory of its target', async () => {
  const moves: [string, string][] = [];
  const {store} = await workspace({rename: async (from, to) => { moves.push([dirname(from), dirname(to)]); await nodeFileOps.rename(from, to); }});
  await store.apply({basis: [await store.read(a), await store.read(c)], writes: [{path: a, bytes: bytes('1')}, {path: c, bytes: bytes('2')}]});
  expect(moves).toHaveLength(2); for (const [from, to] of moves) expect(from).toBe(to);
});
test('programming mistakes are refused before writing', async () => {
  const {store, text} = await workspace(); const basis = [await store.read(a)];
  await expect(store.apply({basis, writes: [{path: a, bytes: bytes('1')}, {path: a, bytes: bytes('2')}]})).rejects.toThrow('重複');
  const upper = managedPath('qa/features/A.yaml');
  await expect(store.apply({basis: [...basis, await store.read(upper)], writes: [{path: a, bytes: bytes('1')}, {path: upper, bytes: bytes('2')}]})).rejects.toThrow();
  await expect(store.apply({basis, writes: [{path: b, bytes: bytes('1')}]})).rejects.toThrow('読まずに');
  expect(() => managedPath('qa/../x')).toThrow(); expect(() => managedPath('../x')).toThrow(); expect(() => managedPath('.git/config')).toThrow();
  expect(await text(a)).toBe('old a');
});
test('list ignores hidden files and refuses what it cannot name', async () => {
  const {root, store} = await workspace(); const directory = managedPath('qa/features');
  await writeFile(join(root, 'qa/features/.DS_Store'), ''); expect((await store.list(directory)).files).toEqual([a, b]);
  expect((await store.list(managedPath('qa/defects'))).files).toEqual([]);
  await writeFile(join(root, 'qa/features/請求.yaml'), ''); await expect(store.list(directory)).rejects.toMatchObject({code: 'WORKSPACE_CONFLICT'});
});
test.skipIf(process.platform === 'win32')('modes: keep the existing one, follow umask for new files', async () => {
  const {root, store} = await workspace(); await chmod(join(root, a), 0o600);
  await store.apply({basis: [await store.read(a), await store.read(c)], writes: [{path: a, bytes: bytes('x')}, {path: c, bytes: bytes('x')}]});
  const mode = async (path: string) => (await stat(join(root, path))).mode & 0o777;
  expect([await mode(a), await mode(c)]).toEqual([0o600, 0o666 & ~process.umask()]);
});
test('a process killed just before the rename leaves the old file', async () => {
  const {root, text} = await workspace();
  const child = spawnSync(process.execPath, ['--no-warnings', '--experimental-strip-types', fileURLToPath(new URL('./kill-before-rename.ts', import.meta.url)), root], {encoding: 'utf8'});
  expect(child.stderr).toBe(''); expect(child.status).not.toBe(0);
  expect(await text(a)).toBe('old a');
  expect((await readdir(join(root, 'qa/features'))).filter((name) => name.startsWith('.veridia-tmp-'))).toHaveLength(1);
  expect((await (await openArtifactStore(root)).list(managedPath('qa/features'))).files).toEqual([a, b]);
});
