import { linkSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, test, vi } from 'vitest';
import { OperationError } from '../src/operation-error.ts';
import { syncWorkspaceIndex } from '../src/sqlite-index.ts';
import { workspaceWith } from './workspace.ts';

const INDEX = '.veridia/index.sqlite';
const LOCK = '.veridia/index.lock';
const TEMP = '.veridia/.veridia-tmp-00000000-0000-4000-8000-000000000000';
const files = { 'qa/project.yaml': 'schemaVersion: 1\n' };
const conflict = { name: 'OperationError', code: 'WORKSPACE_CONFLICT' };
const failed = { name: 'OperationError', code: 'WRITE_FAILED' };

vi.mock('node:crypto', async (original) => ({
  ...await original<typeof import('node:crypto')>(),
  randomUUID: () => '00000000-0000-4000-8000-000000000000',
}));

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, lstat: vi.fn(fs.lstat), mkdir: vi.fn(fs.mkdir), open: vi.fn(fs.open), unlink: vi.fn(fs.unlink) };
});
const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(lstat).mockReset();
  vi.mocked(mkdir).mockReset();
  vi.mocked(open).mockReset();
  vi.mocked(unlink).mockReset();
});

test('a concurrent creator can finish while the cache directory is being created', async () => {
  const root = await workspaceWith(files);
  let creating = false;
  vi.mocked(mkdir).mockImplementationOnce(async (path, options) => {
    creating = true;
    await fs.mkdir(path);
    const result = await fs.mkdir(path, options);
    creating = false;
    return result;
  });
  vi.mocked(lstat).mockImplementation(async (path) => {
    if (creating) throw new Error('directory creation still pending');
    return fs.lstat(path);
  });
  await expect(syncWorkspaceIndex(root)).resolves.toHaveLength(1);
  expect((await readdir(join(root, '.veridia'))).sort()).toEqual(['index.lock', 'index.sqlite']);
});

test('an existing cache directory needs no permission to create directories', async () => {
  const root = await workspaceWith({ ...files, [LOCK]: '' });
  vi.mocked(mkdir).mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));
  await expect(syncWorkspaceIndex(root)).resolves.toHaveLength(1);
});

test('failure to inspect an index sidecar prevents any database from opening', async () => {
  const root = await workspaceWith({ ...files, [INDEX]: 'damaged' });
  const cause = Object.assign(new Error('read denied'), { code: 'EACCES' });
  vi.mocked(lstat).mockImplementation(async (path) => {
    if (path === join(root, INDEX + '-shm')) throw cause;
    return fs.lstat(path);
  });
  await expect(syncWorkspaceIndex(root)).rejects.toMatchObject({
    ...failed, cause, message: 'インデックスの同期に失敗しました。',
  });
  expect(await readdir(join(root, '.veridia'))).toEqual(['index.sqlite']);
  expect(await readFile(join(root, INDEX), 'utf8')).toBe('damaged');
});

test.each(['acquisition', 'commit'])('a missing lock after %s prevents publication', async (stage) => {
  const root = await workspaceWith({ ...files, [INDEX]: 'damaged' });
  let missing = stage === 'acquisition';
  vi.mocked(lstat).mockImplementation(async (path) => {
    if (missing && path === join(root, LOCK)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return fs.lstat(path);
  });
  const onBeforeCommit = vi.fn(() => { missing = true; });
  await expect(syncWorkspaceIndex(root, { faultHooks: { onBeforeCommit } }))
    .rejects.toMatchObject({ ...conflict, details: { path: LOCK } });
  expect(onBeforeCommit).toHaveBeenCalledTimes(stage === 'acquisition' ? 0 : 1);
  expect(await readFile(join(root, INDEX), 'utf8')).toBe('damaged');
  expect((await readdir(join(root, '.veridia'))).sort()).toEqual(['index.lock', 'index.sqlite']);
});

test.each([
  { code: 'WRITE_FAILED', cause: new Error('commit aborted') },
  { code: 'SQLITE_LOCK_CONFLICT', cause: Object.assign(new Error('busy'), { errcode: 261 }) },
  { code: 'WORKSPACE_CONFLICT', cause: new OperationError('WORKSPACE_CONFLICT', 'conflict', { path: INDEX }) },
])('cleanup preserves $code and its cause and tries every temporary file', async ({ code, cause }) => {
  const root = await workspaceWith({ ...files, [INDEX]: 'damaged' });
  const path = join(root, TEMP);
  const close = DatabaseSync.prototype.close;
  vi.spyOn(DatabaseSync.prototype, 'close').mockImplementationOnce(function(this: DatabaseSync) {
    close.call(this);
    writeFileSync(path + '-wal', 'wal');
    linkSync(join(root, INDEX), path + '-shm');
    writeFileSync(path + '-journal', 'journal');
  });
  vi.mocked(unlink).mockImplementation(async (file) => {
    if (file === path) throw Object.assign(new Error('removal denied'), { code: 'EPERM' });
    await fs.unlink(file);
  });
  const faultHooks = { onBeforeCommit() { throw cause; } };
  const error = await syncWorkspaceIndex(root, { faultHooks }).catch((reason: unknown) => reason);
  expect(error).toMatchObject({ name: 'OperationError', code });
  expect((error as OperationError).details).toEqual({
    ...(cause instanceof OperationError ? { ...cause.details, applied: [] } : {}),
    leftovers: [path, path + '-shm'],
  });
  expect((error as OperationError).cause).toBe(cause);
  expect(await readFile(join(root, INDEX), 'utf8')).toBe('damaged');
  expect(await readFile(path + '-shm', 'utf8')).toBe('damaged');
  expect((await readdir(join(root, '.veridia'))).sort())
    .toEqual([TEMP.slice(9), TEMP.slice(9) + '-shm', 'index.lock', 'index.sqlite']);
});

test('a sidecar removal error prevents replacing the old database', async () => {
  const root = await workspaceWith({ ...files, [INDEX]: 'damaged', [INDEX + '-wal']: 'old log' });
  const cause = Object.assign(new Error('could not remove WAL'), { code: 'EIO' });
  vi.mocked(unlink).mockRejectedValueOnce(cause);
  const result = syncWorkspaceIndex(root);
  await expect(result).rejects.toMatchObject({ ...failed, cause });
  await expect(result).rejects.toHaveProperty('details', {});
  expect(await readFile(join(root, INDEX), 'utf8')).toBe('damaged');
  expect(await readFile(join(root, INDEX + '-wal'), 'utf8')).toBe('old log');
  expect((await readdir(join(root, '.veridia'))).sort())
    .toEqual(['index.lock', 'index.sqlite', 'index.sqlite-wal']);
});

test.each(['', '-wal', '-shm', '-journal'])('a preexisting temporary file is preserved (%s)', async (suffix) => {
  const path = TEMP + suffix;
  const root = await workspaceWith({ ...files, [path]: 'unrelated' });
  await expect(syncWorkspaceIndex(root)).rejects.toMatchObject(suffix ? {
    ...conflict, details: { path },
  } : { ...failed, cause: { code: 'EEXIST' } });
  expect(await readFile(join(root, path), 'utf8')).toBe('unrelated');
  expect((await readdir(join(root, '.veridia'))).sort()).toEqual([path.slice(9), 'index.lock']);
});

test.each(['-wal', '-shm', '-journal'])('a temporary %s left after close aborts publication', async (suffix) => {
  const root = await workspaceWith({ ...files, [INDEX]: 'damaged' });
  const close = DatabaseSync.prototype.close;
  vi.spyOn(DatabaseSync.prototype, 'close').mockImplementationOnce(function(this: DatabaseSync) {
    close.call(this);
    writeFileSync(join(root, TEMP + suffix), '');
  });
  await expect(syncWorkspaceIndex(root)).rejects.toMatchObject({
    ...failed, message: '一時インデックスの補助ファイルが残っています。',
  });
  expect(await readFile(join(root, INDEX), 'utf8')).toBe('damaged');
  expect((await readdir(join(root, '.veridia'))).sort()).toEqual(['index.lock', 'index.sqlite']);
});

test.each(['bootstrap', 'warm'])('every %s connection closes on success and commit failure', async (mode) => {
  for (const fail of [false, true]) {
    const root = await workspaceWith(files);
    if (mode === 'warm') await syncWorkspaceIndex(root);
    const exec = vi.spyOn(DatabaseSync.prototype, 'exec');
    const close = vi.spyOn(DatabaseSync.prototype, 'close');
    const cause = new Error('failed commit');
    const faultHooks = fail ? { onBeforeCommit() { throw cause; } } : {};
    const result = syncWorkspaceIndex(root, { faultHooks });
    if (fail) await expect(result).rejects.toMatchObject({ ...failed, cause });
    else await expect(result).resolves.toHaveLength(1);

    const connections = new Set(exec.mock.contexts);
    expect(connections.size).toBe(2);
    expect(close).toHaveBeenCalledTimes(2);
    for (const db of connections) expect(close.mock.contexts.includes(db)).toBe(true);
    const gate = exec.mock.calls.findIndex(([sql]) => /BEGIN EXCLUSIVE/i.test(sql));
    const rollback = exec.mock.calls.findIndex(([sql]) => /ROLLBACK/i.test(sql));
    expect(gate).toBeGreaterThanOrEqual(0);
    expect(exec.mock.contexts[rollback] === exec.mock.contexts[gate]).toBe(true);
    vi.restoreAllMocks();
    await rename(join(root, '.veridia'), join(root, 'retired'));
  }
});

test('a rejected gate closes without touching the transaction that owns the lock', async () => {
  const root = await workspaceWith({ ...files, [LOCK]: '' });
  const holder = new DatabaseSync(join(root, LOCK));
  try {
    holder.exec('PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE');
    const close = vi.spyOn(DatabaseSync.prototype, 'close');
    await expect(syncWorkspaceIndex(root, { faultHooks: { busyTimeoutMs: 0 } }))
      .rejects.toMatchObject({ code: 'SQLITE_LOCK_CONFLICT', cause: { errcode: 5 } });
    expect(close).toHaveBeenCalledTimes(1);
    expect(close.mock.contexts.includes(holder)).toBe(false);
    holder.exec('ROLLBACK');
  } finally {
    holder.close();
  }
  expect(await readdir(join(root, '.veridia'))).toEqual(['index.lock']);
});

test('a failed rollback still closes the gate so the next caller can enter', async () => {
  const root = await workspaceWith(files);
  const cause = new Error('failed rollback');
  const original = DatabaseSync.prototype.exec;
  const close = vi.spyOn(DatabaseSync.prototype, 'close');
  vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function(this: DatabaseSync, sql) {
    if (/ROLLBACK/i.test(sql)) throw cause;
    original.call(this, sql);
  });
  await expect(syncWorkspaceIndex(root)).rejects.toMatchObject({ ...failed, cause });
  expect(close).toHaveBeenCalledTimes(2);
  vi.restoreAllMocks();
  await expect(syncWorkspaceIndex(root, { faultHooks: { busyTimeoutMs: 0 } })).resolves.toHaveLength(1);
});

test('the temporary file handle closes before SQLite takes over', async () => {
  const root = await workspaceWith(files);
  let closed = false;
  vi.mocked(open).mockImplementationOnce(async (path, flags) => {
    const handle = await fs.open(path, flags);
    const close = handle.close.bind(handle);
    handle.close = async () => { await close(); closed = true; };
    return handle;
  });
  const onBeforeCommit = vi.fn(() => { expect(closed).toBe(true); });
  await expect(syncWorkspaceIndex(root, { faultHooks: { onBeforeCommit } })).resolves.toHaveLength(1);
  expect(onBeforeCommit).toHaveBeenCalledTimes(1);
});
