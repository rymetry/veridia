import { ChildProcess, execFileSync } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { mkdir, symlink } from 'node:fs/promises';
import { join, posix, win32 } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test, vi } from 'vitest';
import { readInputFile } from '../src/index.ts';
import { inputFilePath } from '../src/input-file.ts';
import { emptyWorkspace, workspaceWith } from './workspace.ts';

test.each([
  ['/', 'audit.json', '/audit.json'],
  ['/work/', 'link/../audit.json', '/work/link/../audit.json'],
  ['/work', 'audit.json', '/work/audit.json'],
  ['/work', '/audit.json', '/audit.json'],
  ['/work', 'D:file', '/work/D:file'],
  ['/work\\', 'file', '/work\\/file'],
])('POSIX input keeps filesystem order at %s with %s', (cwd, file, expected) => {
  expect(inputFilePath(cwd, file, posix)).toBe(expected);
});

test.each([
  ['D:\\', 'audit.json', 'D:\\audit.json'],
  ['D:/work/', 'audit.json', 'D:/work/audit.json'],
  ['D:\\work', 'audit.json', 'D:\\work\\audit.json'],
  ['D:\\work', 'C:/audit.json', 'C:/audit.json'],
  ['\\\\host\\share', 'audit.json', '\\\\host\\share\\audit.json'],
  ['D:\\work', '\\\\host\\share\\file', '\\\\host\\share\\file'],
])('Windows input keeps the specified drive or share at %s with %s', (cwd, file, expected) => {
  expect(inputFilePath(cwd, file, win32)).toBe(expected);
});

test.each(['\\', '/work', 'D:', 'D:work', '\\\\host', 'relative'])(
  'Windows rejects a working directory without a complete root: %s', (cwd) => {
    expect(() => inputFilePath(cwd, 'host\\share\\file', win32))
      .toThrow(expect.objectContaining({ code: 'READ_FAILED', message: '作業ディレクトリには絶対パスが必要です。' }));
  },
);

test.each(['\\audit.json', '/audit.json', 'D:audit.json', 'C:', '\\\\host'])(
  'Windows rejects drive-dependent input %s', (file) => {
    expect(() => inputFilePath('D:\\work', file, win32))
      .toThrow(expect.objectContaining({ code: 'USAGE', message: 'ドライブに依存する入力パスは指定できません。' }));
  },
);

test('explicit input preserves binary data and accepts relative and absolute names', async () => {
  const bytes = Buffer.alloc(1_048_577, 0xff);
  bytes[0] = 0;
  const root = await workspaceWith({ '入力 data': bytes });
  for (const path of ['入力 data', join(root, '入力 data')]) {
    await expect(readInputFile(root, path).then((input) => bytes.equals(input))).resolves.toBe(true);
  }
});

test('empty names and non-absolute working directories never select implicit inputs', async () => {
  const root = await emptyWorkspace();
  await expect(readInputFile(root, '')).rejects.toMatchObject({
    code: 'USAGE', message: '入力ファイルのパスを指定してください。',
  });
  for (const cwd of ['', '.']) {
    await expect(readInputFile(cwd, 'package.json')).rejects.toMatchObject({
      code: 'READ_FAILED', message: '作業ディレクトリには絶対パスが必要です。',
    });
  }
});

test('a missing file and a directory retain the filesystem failure', async () => {
  const root = await emptyWorkspace();
  await expect(readInputFile(root, 'missing')).rejects.toMatchObject({
    code: 'READ_FAILED', message: '入力ファイルが見つかりません。', cause: { code: 'ENOENT' },
  });
  await expect(readInputFile(root, '.')).rejects.toMatchObject({
    code: 'READ_FAILED', message: '入力ファイルを読み取れませんでした。', cause: { code: 'EISDIR' },
  });
});

test.skipIf(process.platform === 'win32')('POSIX resolves each path component in filesystem order', async () => {
  const root = await workspaceWith({ 'audit.json': 'wrong', 'sub/audit.json': 'correct' });
  await mkdir(join(root, 'sub/dir'));
  await symlink('sub/dir', join(root, 'link'));
  for (const name of ['link/../audit.json', root + '/link/../audit.json']) {
    expect(await readInputFile(root, name)).toEqual(Buffer.from('correct'));
  }
  for (const name of ['audit.json/', 'audit.json/.', 'audit.json/../audit.json']) {
    await expect(readInputFile(root, name)).rejects.toMatchObject({
      code: 'READ_FAILED', cause: { code: 'ENOTDIR' },
    });
  }
  await expect(readInputFile(root, 'absent/../audit.json')).rejects.toMatchObject({
    code: 'READ_FAILED', cause: { code: 'ENOENT' },
  });
});

function tryExclusive(path: string) {
  return execFileSync(process.execPath, ['--no-warnings', '-e', `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    try { db.exec('BEGIN EXCLUSIVE'); }
    catch (error) { process.stdout.write(String(error.errcode)); }
    finally { db.close(); }`, path], { encoding: 'utf8' });
}

test.skipIf(process.platform === 'win32').each([
  ['index.lock', 'PRAGMA journal_mode=MEMORY'],
  ['index.sqlite', 'CREATE TABLE items(id INTEGER)'],
])('a POSIX input read preserves the SQLite lock on %s even through an alias', async (name, setup) => {
  const root = await emptyWorkspace();
  await mkdir(join(root, '.veridia'));
  const file = '.veridia/' + name;
  const path = join(root, file);
  const db = new DatabaseSync(path);
  try {
    db.exec(setup + '; BEGIN EXCLUSIVE');
    await symlink(file, join(root, 'alias'));
    expect(tryExclusive(path)).toBe('5');
    for (const input of [file, 'alias']) {
      await readInputFile(root, input);
      expect(tryExclusive(path)).toBe('5');
    }
    db.exec('ROLLBACK');
    expect(tryExclusive(path)).toBe('');
  } finally {
    db.close();
  }
});

test('a noisy Node preload cannot add bytes to an explicit input', async () => {
  const root = await workspaceWith({ 'data.json': '2' });
  vi.stubEnv('NODE_OPTIONS', '--import=data:text/javascript,console.log(1)');
  try {
    await expect(readInputFile(root, 'data.json')).resolves.toEqual(Buffer.from('2'));
  } finally {
    vi.unstubAllEnvs();
  }
});

test('an input path rejected before starting the reader keeps the original cause', async () => {
  const root = await emptyWorkspace();
  await expect(readInputFile(root, 'bad\0path')).rejects.toMatchObject({
    code: 'READ_FAILED', message: '入力ファイルを読み取れませんでした。',
    cause: { code: 'ERR_INVALID_ARG_VALUE' },
  });
});

test('the isolated file reader starts with its input closed', async () => {
  const root = await workspaceWith({ 'audit.json': '42' });
  const launches = channel('child_process');
  const inputs: boolean[] = [];
  function observe(message: unknown) {
    if (typeof message !== 'object' || !message || !('process' in message)) return;
    const child = message.process;
    if (child instanceof ChildProcess) {
      child.once('spawn', () => inputs.push(child.stdin?.writableEnded === true));
    }
  }
  launches.subscribe(observe);
  try {
    await expect(readInputFile(root, 'audit.json')).resolves.toEqual(Buffer.from('42'));
    expect(inputs).toEqual([true]);
  } finally {
    launches.unsubscribe(observe);
  }
});
