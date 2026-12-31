import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { link, mkdir, readFile, readdir, rm, stat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { syncWorkspaceIndex } from '../src/sqlite-index.ts';
import { emptyWorkspace, everything, put, workspaceWith } from './workspace.ts';

const INDEX = '.veridia/index.sqlite';
const LOCK = '.veridia/index.lock';
const files = { 'qa/project.yaml': 'schemaVersion: 1\n' };
const conflict = { name: 'OperationError', code: 'WORKSPACE_CONFLICT' };

async function expectProtected(root: string): Promise<void> {
  const before = await everything(root);
  await expect(syncWorkspaceIndex(root)).rejects.toMatchObject(conflict);
  expect(await everything(root)).toEqual(before);
}

test.each([
  '.veridia', '.Veridia/file', '.veridia/.git', '.veridia/.GIT/config',
  '.veridia/Index.sqlite', '.veridia/INDEX.lock', '.veridia/index.SQLITE-wal',
  '.veridia/index.lock-SHM', LOCK, `${INDEX}-wal`, `${INDEX}-shm`, `${INDEX}-journal`,
])('an incompatible entry at %s is untouched and no lock is created', async (path) => {
  await expectProtected(await workspaceWith({ ...files, [path]: '1' }));
});

test.each(['.Veridia', '.veridia/.GIT', '.veridia/Index.sqlite', '.veridia/index.lock-WAL'])(
  'a conflicting cache entry is named in the diagnostic (%s)', async (path) => {
    const root = await workspaceWith({ ...files, [path]: 'reserved' });
    await expect(syncWorkspaceIndex(root)).rejects.toMatchObject({
      ...conflict, details: { path }, message: `${path} をインデックスに使用できません。`,
    });
    expect(await readFile(join(root, path), 'utf8')).toBe('reserved');
  },
);

test('a nonempty lock file is rejected before SQLite can contend for it', async () => {
  const root = await workspaceWith({ ...files, [LOCK]: '' });
  const holder = new DatabaseSync(join(root, LOCK));
  try {
    holder.exec('CREATE TABLE personal(data TEXT); BEGIN EXCLUSIVE');
    await expect(syncWorkspaceIndex(root, { faultHooks: { busyTimeoutMs: 0 } }))
      .rejects.toMatchObject({ ...conflict, details: { path: LOCK } });
    holder.exec('ROLLBACK');
  } finally {
    holder.close();
  }
  expect(await readdir(join(root, '.veridia'))).toEqual(['index.lock']);
});

test.each(['-wal', '-shm', '-journal'])('a lock sidecar always conflicts, even when empty (%s)', async (suffix) => {
  const root = await workspaceWith({ ...files, [LOCK]: '', [LOCK + suffix]: '' });
  await expectProtected(root);
});

test.each([INDEX, LOCK, `${INDEX}-wal`, `${INDEX}-shm`, `${INDEX}-journal`])(
  'an empty hard link at %s is protected before any database is opened',
  async (path) => {
    const root = await workspaceWith({ ...files, '.veridia/unrelated': '', 'other': '' });
    await link(join(root, 'other'), join(root, path));
    await expectProtected(root);
    expect((await stat(join(root, 'other'))).nlink).toBe(2);
  },
);

test.each(['.veridia', INDEX, LOCK, `${INDEX}-wal`, `${INDEX}-shm`, `${INDEX}-journal`])(
  'an unexpected directory link at %s is never followed',
  async (path) => {
    const root = await workspaceWith(files);
    const other = await emptyWorkspace();
    if (path !== '.veridia') await mkdir(join(root, '.veridia'));
    await symlink(other, join(root, path), 'junction');
    await expect(syncWorkspaceIndex(root)).rejects.toMatchObject(conflict);
    expect(await readdir(other)).toEqual([]);
    if (path !== '.veridia') expect(await readdir(join(root, '.veridia'))).toEqual([path.slice(9)]);
  },
);

test('an empty orphan sidecar can be replaced together with an empty lock', async () => {
  const root = await workspaceWith({ ...files, [LOCK]: '', [INDEX + '-wal']: '',
    [INDEX + '-shm']: '', [INDEX + '-journal']: '', '.veridia/notes': 'メモ' });
  await expect(syncWorkspaceIndex(root)).resolves.toMatchObject([{ path: 'qa/project.yaml' }]);
  expect((await readdir(join(root, '.veridia'))).sort()).toEqual(['index.lock', 'index.sqlite', 'notes']);
  expect(await readFile(join(root, '.veridia/notes'), 'utf8')).toBe('メモ');
});

function header(id: number): Buffer {
  const data = Buffer.alloc(100);
  data.write('SQLite format 3\0');
  data.set([0xc2, 0x80], 16);
  data.writeUInt32BE(id, 68);
  return data;
}

test.each([0, 1, 0x56524448, 0x5652444a, 0xffffffff])(
  'the 100-byte binary header alone protects a foreign application id %d',
  async (id) => {
    const bytes = header(id);
    const root = await workspaceWith({ ...files, [INDEX]: bytes });
    await expect(syncWorkspaceIndex(root)).rejects.toMatchObject({ ...conflict, details: { path: INDEX } });
    expect(await readdir(join(root, '.veridia'))).toEqual(['index.sqlite']);
    expect(await readFile(join(root, INDEX))).toEqual(bytes);
  },
);

test('a broken owned header, unlike a foreign header, can be replaced', async () => {
  const root = await workspaceWith({ ...files, [INDEX]: header(0x56524449),
    [INDEX + '-wal']: 'stale', [INDEX + '-shm']: 'stale', [INDEX + '-journal']: 'stale' });
  await expect(syncWorkspaceIndex(root)).resolves.toMatchObject([{ path: 'qa/project.yaml' }]);
  const db = new DatabaseSync(join(root, INDEX));
  try {
    expect(db.prepare('SELECT path FROM files').all()).toEqual([{ path: 'qa/project.yaml' }]);
  } finally {
    db.close();
  }
});

const NODE_DB = `const {DatabaseSync} = require('node:sqlite');
const db = new DatabaseSync(process.argv[1]);`;

test('checking ownership preserves the exclusive lock of another connection in the same process', async () => {
  const root = await workspaceWith({ ...files, [INDEX]: '' });
  const path = join(root, INDEX);
  const database = new DatabaseSync(path);
  try {
    database.exec('CREATE TABLE personal(name TEXT); BEGIN EXCLUSIVE');
    await expect(syncWorkspaceIndex(root)).rejects.toMatchObject(conflict);
    // このプロセスで DB を読み直すと、POSIX のロックが外れて試験にならない。
    const outcome = execFileSync(process.execPath, ['--no-warnings', '-e', `${NODE_DB}
      try { db.exec('BEGIN EXCLUSIVE'); }
      catch (error) { process.stdout.write(String(error.errcode)); }
      finally { db.close(); }`, path], { encoding: 'utf8' });
    expect(outcome).toBe('5');
    database.exec('ROLLBACK');
    expect(database.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
  } finally {
    database.close();
  }
  expect(await readdir(join(root, '.veridia'))).toEqual(['index.sqlite']);
});

test.each([['WAL', '-wal'], ['DELETE', '-journal']])(
  'foreign %s databases retain all bytes including uncheckpointed or hot sidecars',
  async (mode, suffix) => {
    const root = await workspaceWith({ ...files, [INDEX]: '' });
    const path = join(root, INDEX);
    // 接続を閉じずに終了し、次の接続が復旧処理を走らせる状態を残す。
    execFileSync(process.execPath, ['--no-warnings', '-e', `${NODE_DB}
      db.exec("CREATE TABLE personal(data BLOB); INSERT INTO personal VALUES (zeroblob(90000));");
      db.exec("PRAGMA journal_mode=${mode}; PRAGMA cache_size = 3; BEGIN IMMEDIATE;");
      db.exec("UPDATE personal SET data=randomblob(90000);");
      if ("${mode}" === "WAL") db.exec("COMMIT");
      process.exit(0);`, path]);
    expect((await stat(path + suffix)).size).toBeGreaterThan(512);
    const snapshot = async () => {
      const names = (await readdir(join(root, '.veridia'))).sort();
      return Promise.all(names.map(async (name) => [name, await readFile(join(root, '.veridia', name))]));
    };
    const before = await snapshot();
    await expect(syncWorkspaceIndex(root)).rejects.toMatchObject(conflict);
    expect(await snapshot()).toEqual(before);
  },
);

test('an external WAL writer blocks synchronization and termination releases its lock', async () => {
  const root = await workspaceWith(files);
  await expect(syncWorkspaceIndex(root)).resolves.toMatchObject([{ path: 'qa/project.yaml' }]);
  const child = spawn(process.execPath, ['--no-warnings', '-e', `${NODE_DB}
    db.exec('BEGIN EXCLUSIVE');
    process.stdout.write('ready');
    process.stdin.resume();`, join(root, INDEX)]);
  const closed = once(child, 'close');
  try {
    const [ready] = await Promise.race([once(child.stdout, 'data'), closed]);
    expect(String(ready)).toBe('ready');
    await expect(syncWorkspaceIndex(root, { faultHooks: { busyTimeoutMs: 20 } }))
      .rejects.toMatchObject({ name: 'OperationError', code: 'SQLITE_LOCK_CONFLICT' });
    expect(await readFile(join(root, 'qa/project.yaml'), 'utf8')).toBe(files['qa/project.yaml']);
  } finally {
    child.stdin.end();
    await closed;
  }
  await expect(syncWorkspaceIndex(root)).resolves.toMatchObject([{ path: 'qa/project.yaml' }]);
  await rm(root, { recursive: true });
});

test('ownership is rechecked before a rebuilt database replaces the old one', async () => {
  const root = await workspaceWith({ ...files, [INDEX]: 'broken' });
  const foreign = header(123);
  const faultHooks = { onBeforeCommit: () => writeFileSync(join(root, INDEX), foreign) };
  await expect(syncWorkspaceIndex(root, { faultHooks })).rejects.toMatchObject(conflict);
  expect((await readdir(join(root, '.veridia'))).sort()).toEqual(['index.lock', 'index.sqlite']);
  expect(await readFile(join(root, INDEX))).toEqual(foreign);
});

test('the gate is held even while creating a fresh index', async () => {
  const root = await workspaceWith(files);
  const held: number[] = [];
  const onBeforeCommit = () => {
    const contender = new DatabaseSync(join(root, LOCK));
    try {
      contender.exec('PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE');
    } catch (error) {
      if (!(error instanceof Error && 'errcode' in error)) throw error;
      held.push(Number(error.errcode));
    } finally {
      contender.close();
    }
  };
  await expect(syncWorkspaceIndex(root, { faultHooks: { onBeforeCommit } })).resolves.toHaveLength(1);
  await put(root, { 'qa/features/second.yaml': 'schemaVersion: 1' });
  await expect(syncWorkspaceIndex(root, { faultHooks: { onBeforeCommit } })).resolves.toHaveLength(2);
  expect(held).toEqual([5, 5]);
});
