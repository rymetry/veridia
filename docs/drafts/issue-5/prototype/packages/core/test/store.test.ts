import {expect, test} from 'vitest';
import {spawnSync} from 'node:child_process';
import {chmod, chown, mkdir, mkdtemp, readdir, readFile, stat, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createArtifactStore} from '../src/artifact-store.ts';
import {nodeFileOps, type FileOps} from '../src/file-ops.ts';
import {managedPath, openArtifactReader, openArtifactStore} from '../src/index.ts';

const bytes = (text: string) => Buffer.from(text);
const [a, b, c] = [managedPath('qa/features/a.yaml'), managedPath('qa/features/b.yaml'), managedPath('qa/decisions/c.yaml')];
async function workspace(ops: Partial<FileOps> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'store-'));
  await mkdir(join(root, 'qa/features'), {recursive: true});
  await writeFile(join(root, a), 'old a'); await writeFile(join(root, b), 'old b');
  return {root, store: await createArtifactStore(root, {...nodeFileOps, ...ops}, (path) => path.startsWith('qa/')), text: (path: string) => readFile(join(root, path), 'utf8')};
}
const half: FileOps['writeNew'] = async (path, content, attributes) => { await nodeFileOps.writeNew(path, content.subarray(0, 1), attributes); throw new Error('ENOSPC'); };
let calls = 0;
const second = <T extends unknown[]>(real: (...args: T) => Promise<void>) => { calls = 0; return async (...args: T) => { if (++calls === 2) throw new Error('EPERM'); await real(...args); }; };

test.each<[string, Partial<FileOps>, string[], string]>([
  ['partial temporary file', {writeNew: half}, [], 'old a'],
  ['rename', {rename: async () => { throw new Error('EPERM'); }}, [], 'old a'],
  ['second rename', {rename: second(nodeFileOps.rename)}, [a], 'new a'],
])('%s failure keeps whole files and leaves no temporary file', async (_, fault, applied, expected) => {
  const {root, store, text} = await workspace(fault);
  await expect(store.apply({writes: [{before: await store.read(a), bytes: bytes('new a')}, {before: await store.read(b), bytes: bytes('new b')}]})).rejects.toMatchObject({code: 'WRITE_FAILED', details: {applied, leftovers: []}});
  expect([await text(a), await text(b)]).toEqual([expected, 'old b']);
  expect(await readdir(join(root, 'qa/features'))).toEqual(['a.yaml', 'b.yaml']);
});
test('a failed cleanup does not hide the cause and does not stop the other removals', async () => {
  const {root, store} = await workspace({rename: async () => { throw new Error('EPERM'); }, remove: second(nodeFileOps.remove)});
  const basis = [await store.read(a), await store.read(b)];
  const error = await store.apply({writes: basis.map((before) => ({before, bytes: bytes('x')}))}).catch((e: unknown) => e);
  expect(error).toMatchObject({code: 'WRITE_FAILED', details: {applied: [], leftovers: [expect.stringContaining('.veridia-tmp-')]}});
  expect((await readdir(join(root, 'qa/features'))).length).toBe(3);
});
test('a changed basis that is not written stops the write', async () => {
  const {root, store} = await workspace();
  const [basis, before] = [[await store.read(a)], await store.read(c)];
  await writeFile(join(root, a), 'edited');
  await expect(store.apply({basis, writes: [{before, bytes: bytes('approved')}]})).rejects.toMatchObject({code: 'WORKSPACE_CONFLICT', details: {path: a}});
  expect(await readdir(join(root, 'qa'))).toEqual(['features']);
});
test('an edit made while temporary files are written stops the write', async () => {
  let root = '';
  const w = await workspace({writeNew: async (...args) => { await nodeFileOps.writeNew(...args); await writeFile(join(root, a), 'edited'); }});
  root = w.root;
  await expect(w.store.apply({writes: [{before: await w.store.read(a), bytes: bytes('new')}]})).rejects.toMatchObject({code: 'WORKSPACE_CONFLICT'});
  expect(await w.text(a)).toBe('edited');
});
test('missing parent directories are created, and links are refused', async () => {
  const {root, store, text} = await workspace();
  await store.apply({writes: [{before: await store.read(c), bytes: bytes('new')}]});
  expect(await text(c)).toBe('new');
  await symlink(tmpdir(), join(root, 'qa/questions'), 'junction');
  await expect(store.read(managedPath('qa/questions/q.yaml'))).rejects.toMatchObject({code: 'WORKSPACE_CONFLICT', details: {path: 'qa/questions'}});
});
test('a file added to a listed directory stops the write', async () => {
  const {root, store} = await workspace();
  const [basis, before] = [[await store.list('qa/features')], await store.read(c)];
  await writeFile(join(root, 'qa/features/new.yaml'), '');
  await expect(store.apply({basis, writes: [{before, bytes: bytes('approved')}]})).rejects.toMatchObject({code: 'WORKSPACE_CONFLICT', details: {path: 'qa/features'}});
});
test('the temporary file is in the directory of its target', async () => {
  const moves: [string, string][] = [];
  const {store} = await workspace({rename: async (from, to) => { moves.push([dirname(from), dirname(to)]); await nodeFileOps.rename(from, to); }});
  await store.apply({writes: [{before: await store.read(a), bytes: bytes('1')}, {before: await store.read(c), bytes: bytes('2')}]});
  expect(moves).toHaveLength(2); for (const [from, to] of moves) expect(from).toBe(to);
});
test('programming mistakes are refused before writing', async () => {
  const {root, store, text} = await workspace(); const before = await store.read(a);
  await expect(store.apply({writes: [{before, bytes: bytes('1')}, {before, bytes: bytes('2')}]})).rejects.toThrow('重複');
  await expect(store.apply({writes: [{before, bytes: bytes('1')}, {before: await store.read(managedPath('qa/features/A.yaml')), bytes: bytes('2')}]})).rejects.toThrow();
  expect(await text(a)).toBe('old a');
  const emitting = await openArtifactStore(root, ['qa/generated/briefs', 'qa/generated/specs']);
  for (const path of [a, '.gitignore', 'qa/.gitattributes', 'qa/project.yaml', 'qa/generated/proofs/a.proof.json']) await expect(emitting.apply({writes: [{before: await store.read(managedPath(path)), bytes: bytes('1')}]})).rejects.toThrow('書いてよい場所ではありません');
  expect([await readdir(root), await readdir(join(root, 'qa'))]).toEqual([['qa'], ['features']]);
  await emitting.apply({writes: [{before: await store.read(managedPath('qa/generated/briefs/a.brief.md')), bytes: bytes('1')}]});
  expect(await text('qa/generated/briefs/a.brief.md')).toBe('1');
});
test.each(['qa/features/../../x', '../x', '.git/config', 'qa/', 'qa', 'qa/features', 'qa/features/', 'qa/notes.txt', 'qa/other/a.yaml', 'qa/features/sub/a.yaml', 'qa/features/.hidden', 'qa/features/NUL.yaml', 'qa/features/con', 'qa/features/a.', 'qa/features/請求.yaml'])('a path that is not an artifact file or cannot exist on every OS is refused: %s', (path) => {
  expect(() => managedPath(path)).toThrow('管理対象のパスではありません');
});
test('list reports what it cannot use, and a change there is a change of the listing', async () => {
  const {root, store} = await workspace(); const directory = 'qa/features';
  await writeFile(join(root, 'qa/features/.DS_Store'), ''); expect(await store.list(directory)).toEqual({path: directory, files: [a, b], unexpected: []});
  expect((await store.list('qa/defects')).files).toEqual([]);
  const basis = [await store.list(directory)];
  await writeFile(join(root, 'qa/features/請求.yaml'), ''); await mkdir(join(root, 'qa/features/img'));
  expect(await store.list(directory)).toEqual({path: directory, files: [a, b], unexpected: ['qa/features/img', 'qa/features/請求.yaml']});
  await expect(store.apply({basis, writes: [{before: await store.read(c), bytes: bytes('x')}]})).rejects.toMatchObject({code: 'WORKSPACE_CONFLICT'});
});
test.skipIf(process.platform === 'win32').each(['before', 'while'])('a file that already has the wanted content is success, and is not touched: %s the write', async (when) => {
  let root = ''; const theirs = async () => { await writeFile(join(root, a), 'new'); await chmod(join(root, a), 0o600); };
  const w = await workspace({writeNew: async (...args) => { await nodeFileOps.writeNew(...args); if (when === 'while') await theirs(); }}); root = w.root;
  const before = await w.store.read(a); if (when === 'before') await theirs();
  expect(await w.store.apply({writes: [{before, bytes: bytes('new')}, {before: await w.store.read(b), bytes: bytes('new b')}]})).toEqual([b]);
  expect((await stat(join(root, a))).mode & 0o777).toBe(0o600); expect(await readdir(join(root, 'qa/features'))).toEqual(['a.yaml', 'b.yaml']);
});
test('a failed write removes the directories it made, and only the empty ones', async () => {
  const {root, store} = await workspace({rename: async () => { await writeFile(join(root, 'qa/decisions/theirs'), ''); throw new Error('EPERM'); }});
  await expect(store.apply({writes: [{before: await store.read(managedPath('qa/generated/proofs/y.proof.json')), bytes: bytes('1')}, {before: await store.read(c), bytes: bytes('1')}]})).rejects.toMatchObject({code: 'WRITE_FAILED'});
  expect(await readdir(join(root, 'qa'))).toEqual(['decisions', 'features']); expect(await readdir(join(root, 'qa/decisions'))).toEqual(['theirs']);
});
test('a directory that cannot be removed is reported, and does not hide the cause', async () => {
  const {root, store} = await workspace({rename: async () => { throw new Error('ENOSPC'); }, removeEmptyDirectory: async () => { throw new Error('EACCES'); }});
  await expect(store.apply({writes: [{before: await store.read(c), bytes: bytes('1')}]})).rejects.toMatchObject({code: 'WRITE_FAILED', cause: {message: 'ENOSPC'}, details: {applied: [], leftovers: [expect.stringMatching(/decisions$/)]}});
  expect(await readdir(join(root, 'qa'))).toEqual(['decisions', 'features']);
});
test.skipIf(process.getuid?.() !== 0)('root keeps the owner of a file', async () => {
  const {root, store} = await workspace(); await chown(join(root, a), 65534, 65534);
  await store.apply({writes: [{before: await store.read(a), bytes: bytes('x')}]});
  const {uid, gid} = await stat(join(root, a)); expect([uid, gid]).toEqual([65534, 65534]);
});
test.skipIf(process.platform === 'win32')('modes: keep the existing one, follow umask for new files', async () => {
  const {root, store} = await workspace(); await chmod(join(root, a), 0o600);
  await store.apply({writes: [{before: await store.read(a), bytes: bytes('x')}, {before: await store.read(c), bytes: bytes('x')}]});
  const mode = async (path: string) => (await stat(join(root, path))).mode & 0o777;
  expect([await mode(a), await mode(c)]).toEqual([0o600, 0o666 & ~process.umask()]);
});
test('a process killed just before the rename leaves the old file', async () => {
  const {root, text} = await workspace();
  const child = spawnSync(process.execPath, ['--no-warnings', '--experimental-strip-types', fileURLToPath(new URL('./kill-before-rename.ts', import.meta.url)), root], {encoding: 'utf8'});
  expect(child.stderr).toBe(''); expect(child.status).not.toBe(0);
  expect(await text(a)).toBe('old a');
  expect((await readdir(join(root, 'qa/features'))).filter((name) => name.startsWith('.veridia-tmp-'))).toHaveLength(1);
  expect((await (await openArtifactReader(root)).list('qa/features')).files).toEqual([a, b]);
});
