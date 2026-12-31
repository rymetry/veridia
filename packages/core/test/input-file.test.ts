import { execFileSync } from 'node:child_process';
import { mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { readInputFile } from '../src/index.ts';
import { emptyWorkspace, workspaceWith } from './workspace.ts';

test('explicit input preserves binary data and accepts relative and absolute names', async () => {
  const bytes = Buffer.alloc(1_048_577, 0xff);
  bytes[0] = 0;
  const root = await workspaceWith({ '入力 data': bytes });
  for (const path of ['入力 data', join(root, '入力 data')]) {
    expect(bytes.equals(await readInputFile(root, path))).toBe(true);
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
