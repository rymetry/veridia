import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { lstat, open, readFile, readdir, rename, stat, writeFile, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { afterEach, expect, test, vi } from 'vitest';
import { syncWorkspaceIndex } from '../src/sqlite-index.ts';
import { workspaceWith } from './workspace.ts';

const INDEX = '.veridia/index.sqlite';
const files = { 'qa/project.yaml': 'schemaVersion: 1\n' };
const failure = { name: 'OperationError', code: 'WRITE_FAILED' };
const os = vi.hoisted(() => ({ platform: 'linux', dd: true, header: undefined as Buffer | undefined, ioError: false }));

vi.mock('node:process', async (original) => ({
  ...await original<typeof import('node:process')>(),
  get platform() { return os.platform; },
}));

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, lstat: vi.fn(fs.lstat), open: vi.fn(fs.open), rename: vi.fn(fs.rename) };
});
const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

vi.mock('node:child_process', async (original) => {
  const child = await original<typeof import('node:child_process')>();
  return {
    ...child,
    execFile: vi.fn((file: string, args: string[], options: { encoding: 'buffer' },
      done: (error: Error | null, data?: Buffer) => void) => {
      const error = os.ioError || (!os.dd && file.endsWith('/dd'));
      if (!error && !os.header) return child.execFile(file, args, options, done);
      const stdout = new EventEmitter();
      let ended = false;
      const stdin = { end() { ended = true; } };
      queueMicrotask(() => {
        if (!ended) return done(new Error('stdin still open'));
        if (!error) stdout.emit('data', os.header);
        done(error ? new Error('read failed') : null);
      });
      return { stdin, stdout };
    }),
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(execFile).mockClear();
  vi.mocked(lstat).mockReset();
  vi.mocked(open).mockReset();
  vi.mocked(rename).mockReset();
  Object.assign(os, { platform: 'linux', dd: true, header: undefined, ioError: false });
});

function unlinkDuringStat(target: string, replacement?: string): void {
  let removed = false;
  vi.mocked(lstat).mockImplementation(async (path) => {
    const info = await fs.lstat(path);
    if (path === target && !removed) {
      removed = true;
      if (replacement) await fs.rename(replacement, target);
      else await fs.unlink(target);
      info.nlink = 0;
    }
    return info;
  });
}

test.each([INDEX, INDEX + '-wal'])('recovery tolerates a concurrent unlink of %s before locking', async (path) => {
  const root = await workspaceWith(files);
  await syncWorkspaceIndex(root);
  const target = join(root, path);
  const replacement = path === INDEX ? target + '.new' : undefined;
  if (replacement) await rename(target, replacement);
  await writeFile(target, 'stale');
  unlinkDuringStat(target, replacement);
  await expect(syncWorkspaceIndex(root)).resolves.toMatchObject([{ path: 'qa/project.yaml' }]);
  expect((await readdir(join(root, '.veridia'))).sort()).toEqual(['index.lock', 'index.sqlite']);
  expect((await readFile(join(root, INDEX))).subarray(68, 72).toString()).toBe('VRDI');
});

test('an unlinked lock is never treated as an absent lock', async () => {
  const lock = '.veridia/index.lock';
  const root = await workspaceWith({ ...files, [lock]: '' });
  unlinkDuringStat(join(root, lock));
  await expect(syncWorkspaceIndex(root)).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT', details: { path: lock },
  });
  expect(await readdir(join(root, '.veridia'))).toEqual([]);
});

test('a hard link observed before locking protects the file even if its alias disappears', async () => {
  const root = await workspaceWith({ ...files, [INDEX]: 'preserve' });
  const target = join(root, INDEX);
  const alias = join(root, 'other');
  await fs.link(target, alias);
  vi.mocked(lstat).mockImplementation(async (path) => {
    const info = await fs.lstat(path);
    if (path === target && info.nlink === 2) await fs.unlink(alias);
    return info;
  });
  await expect(syncWorkspaceIndex(root)).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT', details: { path: INDEX },
  });
  expect(await readdir(join(root, '.veridia'))).toEqual(['index.sqlite']);
  expect(await readFile(target, 'utf8')).toBe('preserve');
});

test('a foreign replacement is protected before creating the lock', async () => {
  const foreign = Buffer.alloc(100);
  foreign.write('SQLite format 3\0');
  const root = await workspaceWith({ ...files, [INDEX]: 'stale', [INDEX + '.new']: foreign });
  unlinkDuringStat(join(root, INDEX), join(root, INDEX + '.new'));
  await expect(syncWorkspaceIndex(root)).rejects.toMatchObject({ code: 'WORKSPACE_CONFLICT', details: { path: INDEX } });
  expect(await readdir(join(root, '.veridia'))).toEqual(['index.sqlite']);
  expect(await readFile(join(root, INDEX))).toEqual(foreign);
});

test('an unlinked index under lock prevents publication', async () => {
  const root = await workspaceWith({ ...files, [INDEX]: 'stale', [INDEX + '.new']: 'replacement' });
  const onBeforeCommit = () => unlinkDuringStat(join(root, INDEX), join(root, INDEX + '.new'));
  await expect(syncWorkspaceIndex(root, { faultHooks: { onBeforeCommit } })).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT', details: { path: INDEX },
  });
  expect(await readFile(join(root, INDEX), 'utf8')).toBe('replacement');
});

test.each(['WORKSPACE_CONFLICT', 'WRITE_FAILED'])('a completed POSIX reader settles the request with %s', async (code) => {
  const bytes = Buffer.alloc(100);
  bytes.write('SQLite format 3\0');
  os.header = bytes;
  os.ioError = code === 'WRITE_FAILED';
  const root = await workspaceWith({ ...files, [INDEX]: bytes });
  // 入力の終了を待つ子プロセスでも、応答を受け取って処理を終えられることを確かめる。
  const controller = new AbortController();
  try {
    const pending = setTimeout(1500, 'pending', { signal: controller.signal });
    await expect(Promise.race([syncWorkspaceIndex(root), pending])).rejects.toMatchObject({ code });
  } finally {
    controller.abort();
  }
  expect(await readdir(join(root, '.veridia'))).toEqual(['index.sqlite']);
});

test('both POSIX readers request exactly 100 binary bytes before falling back to Node', async () => {
  os.dd = false;
  const bytes = Buffer.alloc(1024);
  bytes.write('SQLite format 3\0');
  const root = await workspaceWith({ ...files, [INDEX]: bytes });
  await expect(syncWorkspaceIndex(root)).rejects.toMatchObject({ code: 'WORKSPACE_CONFLICT' });
  for (const dd of ['/bin/dd', '/usr/bin/dd']) {
    expect(execFile).toHaveBeenCalledWith(dd, ['ibs=1', 'count=100', 'if=' + join(root, INDEX)],
      { encoding: 'buffer' }, expect.any(Function));
  }
  expect(execFile).toHaveBeenCalledWith(process.execPath,
    ['--no-warnings', '-e', expect.any(String), join(root, INDEX)], { encoding: 'buffer' }, expect.any(Function));
});

test('a file below 100 bytes needs no header I/O even when no POSIX reader is available', async () => {
  os.ioError = true;
  const root = await workspaceWith({ ...files, [INDEX]: Buffer.alloc(99) });
  await expect(syncWorkspaceIndex(root)).resolves.toHaveLength(1);
  expect(execFile).not.toHaveBeenCalled();
});

test('the Node fallback reads a binary header and propagates I/O failures without publishing', async () => {
  os.dd = false;
  const bytes = Buffer.alloc(100);
  bytes.write('SQLite format 3\0');
  bytes.set([0xc2, 0x80], 44);
  bytes.writeUInt32BE(0x56524449, 69);
  const root = await workspaceWith({ ...files, [INDEX]: bytes });
  await expect(syncWorkspaceIndex(root)).rejects.toMatchObject({ code: 'WORKSPACE_CONFLICT' });
  os.ioError = true;
  await expect(syncWorkspaceIndex(root)).rejects.toMatchObject(failure);
  expect(await readFile(join(root, INDEX))).toEqual(bytes);
  expect(await readdir(join(root, '.veridia'))).toEqual(['index.sqlite']);
});

test('a successful read ending before byte 100 does not establish foreign ownership', async () => {
  os.header = Buffer.alloc(99);
  os.header.write('SQLite format 3\0');
  const root = await workspaceWith({ ...files, [INDEX]: Buffer.alloc(100) });
  await expect(syncWorkspaceIndex(root)).resolves.toMatchObject([{ path: 'qa/project.yaml' }]);
  expect((await readFile(join(root, INDEX))).subarray(68, 72).toString()).toBe('VRDI');
});

test('a Windows header read error closes the handle and preserves the index', async () => {
  os.platform = 'win32';
  const bytes = Buffer.alloc(100);
  const root = await workspaceWith({ ...files, [INDEX]: bytes });
  const cause = new Error('disk failure');
  const close = vi.fn();
  vi.mocked(open).mockResolvedValueOnce({
    read: vi.fn().mockRejectedValue(cause), close,
  } as unknown as FileHandle);
  await expect(syncWorkspaceIndex(root)).rejects.toMatchObject({ ...failure, cause });
  expect(close).toHaveBeenCalledTimes(1);
  expect(await readFile(join(root, INDEX))).toEqual(bytes);
  expect(await readdir(join(root, '.veridia'))).toEqual(['index.sqlite']);
});

test('a failed Windows header close prevents opening SQLite', async () => {
  os.platform = 'win32';
  const root = await workspaceWith({ ...files, [INDEX]: Buffer.alloc(100) });
  const cause = new Error('close failed');
  vi.mocked(open).mockResolvedValueOnce({
    read: async () => ({ bytesRead: 0 }),
    close: async () => { throw cause; },
  } as unknown as FileHandle);
  await expect(syncWorkspaceIndex(root)).rejects.toMatchObject({ ...failure, cause });
  expect(await readdir(join(root, '.veridia'))).toEqual(['index.sqlite']);
});

test.each([99, 100])('Windows reads to EOF or byte 100 over multiple reads (%d bytes)', async (size) => {
  os.platform = 'win32';
  const root = await workspaceWith({ ...files, [INDEX]: Buffer.alloc(100) });
  const input = Buffer.alloc(size);
  input.write('SQLite format 3\0');
  const close = vi.fn();
  let position = 0;
  const read = async (target: Buffer, start: number, length: number) => {
    if (length <= 0 || start + length > target.length) throw new RangeError('invalid read length');
    const copied = input.copy(target, start, position, position + Math.min(47, length));
    position += copied;
    return { bytesRead: copied };
  };
  vi.mocked(open).mockResolvedValueOnce({ read, close } as unknown as FileHandle);
  if (size === 100) {
    await expect(syncWorkspaceIndex(root)).rejects.toMatchObject({ code: 'WORKSPACE_CONFLICT' });
    expect(await readdir(join(root, '.veridia'))).toEqual(['index.sqlite']);
  } else {
    await expect(syncWorkspaceIndex(root)).resolves.toHaveLength(1);
  }
  expect(position).toBe(size);
  expect(close).toHaveBeenCalledTimes(1);
});

test.each(['EBUSY', 'EACCES', 'EPERM'])('temporary Windows %s retries the publish operation', async (code) => {
  os.platform = 'win32';
  vi.mocked(rename).mockRejectedValueOnce(Object.assign(new Error(code), { code }));
  const root = await workspaceWith({ ...files, [INDEX]: 'broken' });
  await expect(syncWorkspaceIndex(root)).resolves.toHaveLength(1);
  expect(rename).toHaveBeenCalledTimes(2);
  expect((await readFile(join(root, INDEX))).subarray(68, 72).toString()).toBe('VRDI');
});

test('a Windows retry rechecks ownership before replacing the destination', async () => {
  os.platform = 'win32';
  const root = await workspaceWith({ ...files, [INDEX]: 'broken' });
  const foreign = Buffer.alloc(100);
  foreign.write('SQLite format 3\0');
  vi.mocked(rename).mockImplementationOnce(async () => {
    await writeFile(join(root, INDEX), foreign);
    throw Object.assign(new Error('busy'), { code: 'EBUSY' });
  });
  await expect(syncWorkspaceIndex(root)).rejects.toMatchObject({ code: 'WORKSPACE_CONFLICT' });
  expect(rename).toHaveBeenCalledTimes(1);
  expect(await readFile(join(root, INDEX))).toEqual(foreign);
  expect((await readdir(join(root, '.veridia'))).sort()).toEqual(['index.lock', 'index.sqlite']);
});

test.each([
  ['win32', 'EBUSY', 'SQLITE_LOCK_CONFLICT'],
  ['win32', 'EIO', 'WRITE_FAILED'],
  ['linux', 'EBUSY', 'WRITE_FAILED'],
])('failed publish on %s with %s preserves the old file and cleans up', async (platform, code, expected) => {
  os.platform = platform!;
  const cause = Object.assign(new Error(code), { code });
  vi.mocked(rename).mockImplementation(async () => {
    if (vi.mocked(rename).mock.calls.length > 7) throw new Error('retry limit exceeded');
    throw cause;
  });
  const root = await workspaceWith({ ...files, [INDEX]: 'broken' });
  const start = performance.now();
  await expect(syncWorkspaceIndex(root)).rejects.toMatchObject({ code: expected, cause });
  if (expected === 'SQLITE_LOCK_CONFLICT') expect(performance.now() - start).toBeGreaterThanOrEqual(300);
  expect(rename).toHaveBeenCalledTimes(expected === 'SQLITE_LOCK_CONFLICT' ? 7 : 1);
  expect(await readFile(join(root, INDEX), 'utf8')).toBe('broken');
  expect((await readdir(join(root, '.veridia'))).sort()).toEqual(['index.lock', 'index.sqlite']);
});

test('unexpected decoder errors are reported without replacing the database', async () => {
  const root = await workspaceWith({ 'qa/questions/Q-1.yaml': 'schemaVersion: 1\nfeature: FEAT-one\n' });
  await expect(syncWorkspaceIndex(root)).resolves.toHaveLength(1);
  const inode = (await stat(join(root, INDEX))).ino;
  const cause = new RangeError('decoder failure');
  const parse = JSON.parse;
  vi.spyOn(JSON, 'parse').mockImplementation((text, reviver) => {
    if (text === '"FEAT-one"') throw cause;
    return parse(text, reviver);
  });
  await expect(syncWorkspaceIndex(root)).rejects.toMatchObject({ ...failure, cause });
  expect((await stat(join(root, INDEX))).ino).toBe(inode);
});

test.each([5, 6, 261, 262])('SQLite lock code %i retains the original failure', async (errcode) => {
  const root = await workspaceWith(files);
  const cause = Object.assign(new Error('busy'), { errcode });
  const faultHooks = { onBeforeCommit() { throw cause; } };
  await expect(syncWorkspaceIndex(root, { faultHooks })).rejects.toMatchObject({
    code: 'SQLITE_LOCK_CONFLICT', cause,
    message: 'インデックスのロックを取得できませんでした。ほかの処理の終了後に再実行してください。',
  });
  expect(await readdir(join(root, '.veridia'))).toEqual(['index.lock']);
});

test('an invalid timeout reports the usage error before opening the gate', async () => {
  const root = await workspaceWith(files);
  await expect(syncWorkspaceIndex(root, { faultHooks: { busyTimeoutMs: NaN } })).rejects.toMatchObject({
    code: 'USAGE', message: 'ロック待機時間が範囲外です。',
  });
  expect(await readdir(join(root, '.veridia'))).toEqual([]);
});

test('gate, bootstrap and warm connections each receive a full busy timeout', async () => {
  const root = await workspaceWith(files);
  const original = DatabaseSync.prototype.exec;
  const timeouts: unknown[] = [];
  vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function(this: DatabaseSync, sql) {
    original.call(this, sql);
    if (/busy_timeout/i.test(sql)) timeouts.push(this.prepare('PRAGMA busy_timeout').get()?.timeout);
  });
  await expect(syncWorkspaceIndex(root)).resolves.toHaveLength(1);
  await expect(syncWorkspaceIndex(root)).resolves.toHaveLength(1);
  for (const busyTimeoutMs of [0, 73, 2147483647]) {
    await expect(syncWorkspaceIndex(root, { faultHooks: { busyTimeoutMs } })).resolves.toHaveLength(1);
  }
  expect(timeouts).toEqual([5000, 5000, 5000, 5000, 0, 0, 73, 73, 2147483647, 2147483647]);
});

test.each([
  ['journal_mode', "SELECT 'delete' AS journal_mode"],
  ['wal_checkpoint', 'SELECT 1 AS busy, 0 AS log, 0 AS checkpointed'],
  ['wal_checkpoint', 'SELECT 0 AS busy, 2 AS log, 1 AS checkpointed'],
])('a failed %s on bootstrap never publishes a partial database (%s)', async (pragma, sql) => {
  const root = await workspaceWith({ ...files, [INDEX]: 'broken' });
  const original = DatabaseSync.prototype.prepare;
  vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function(this: DatabaseSync, query) {
    return original.call(this, query.includes(pragma!) ? sql! : query);
  });
  const message = pragma === 'journal_mode'
    ? 'インデックスを WAL モードに変更できませんでした。'
    : 'インデックスのチェックポイントが完了しませんでした。';
  await expect(syncWorkspaceIndex(root)).rejects.toMatchObject({ ...failure, message });
  expect(await readFile(join(root, INDEX), 'utf8')).toBe('broken');
  expect((await readdir(join(root, '.veridia'))).sort()).toEqual(['index.lock', 'index.sqlite']);
});

test.each([
  ['journal_mode', "SELECT 'delete' AS journal_mode"],
  ['integrity_check', "SELECT 'malformed' AS integrity_check"],
])('a failed %s on an owned database triggers full recovery', async (pragma, sql) => {
  const root = await workspaceWith(files);
  await expect(syncWorkspaceIndex(root)).resolves.toHaveLength(1);
  const inode = (await stat(join(root, INDEX))).ino;
  const original = DatabaseSync.prototype.prepare;
  let first = true;
  vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function(this: DatabaseSync, query) {
    if (first && query.includes(pragma!)) {
      first = false;
      return original.call(this, sql!);
    }
    return original.call(this, query);
  });
  await expect(syncWorkspaceIndex(root)).resolves.toHaveLength(1);
  expect((await stat(join(root, INDEX))).ino).not.toBe(inode);
});
