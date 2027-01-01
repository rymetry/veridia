import { execFileSync } from 'node:child_process';
import { chmod, chown, mkdir, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { nodeFileOps as ops, pointsToFile } from '../src/file-ops.ts';
import { emptyWorkspace, everything, workspaceWith } from './workspace.ts';

const onWindows = process.platform === 'win32';
const isRoot = process.getuid?.() === 0;
const content = Buffer.from('content');

test('entries are told apart without following links', async () => {
  const root = await workspaceWith({ file: 'x', 'directory/inner': 'y' });
  await symlink(tmpdir(), join(root, 'link'), 'junction');
  await symlink(join(root, 'nowhere'), join(root, 'broken'), 'junction');
  const names = ['file', 'directory', 'link', 'broken', 'absent'];
  const kinds = await Promise.all(names.map((name) => ops.kind(join(root, name))));
  expect(kinds).toEqual(['file', 'directory', 'other', 'other', 'absent']);
  await expect(Promise.all(names.map(name => pointsToFile(join(root, name)))))
    .resolves.toStrictEqual([true, false, false, false, false]);
});

test.skipIf(onWindows)('a pipe is not taken for a file or a directory', async () => {
  const pipe = join(await emptyWorkspace(), 'pipe');
  execFileSync('mkfifo', [pipe]);
  expect(await ops.kind(pipe)).toBe('other');
});

test.skipIf(onWindows)('an error other than absence is not taken for absence', async () => {
  const root = await workspaceWith({ file: 'x' });
  await expect(ops.kind(join(root, 'file/inner'))).rejects.toMatchObject({ code: 'ENOTDIR' });
  await expect(ops.attributes(join(root, 'file/inner'))).rejects.toMatchObject({ code: 'ENOTDIR' });
});

test('the attributes of a file are its mode and owner, and an absent file has none', async () => {
  const root = await workspaceWith({ file: 'x' });
  const { mode, uid, gid } = await stat(join(root, 'file'));
  expect(await ops.attributes(join(root, 'file'))).toEqual({ mode: mode & 0o777, uid, gid });
  expect(await ops.attributes(join(root, 'absent'))).toBeUndefined();
});

test('the actual name is the one on the disk, however the path is written', async () => {
  const root = await workspaceWith({ 'Directory/File': 'x' });
  expect(await ops.actualName(join(root, 'Directory'))).toBe('Directory');
  expect(await ops.actualName(join(root, 'Directory/File'))).toBe('File');
  // 大文字と小文字を区別する場所では、別の名前には何もない。
  const isAbsent = (await ops.kind(join(root, 'directory'))) === 'absent';
  expect(await ops.actualName(join(root, 'directory/file'))).toBe(isAbsent ? undefined : 'File');
});

test('what is absent has no content and no names', async () => {
  const root = await workspaceWith({ file: 'x' });
  expect(await ops.read(join(root, 'file'))).toEqual(Buffer.from('x'));
  expect(await ops.names(root)).toEqual(['file']);
  await expect(ops.read(join(root, 'absent'))).resolves.toBeUndefined();
  await expect(ops.names(join(root, 'absent'))).resolves.toEqual([]);
  await expect(ops.actualName(join(root, 'absent'))).resolves.toBeUndefined();
});

test('what cannot be read is not taken for absent', async () => {
  const root = await workspaceWith({ file: 'x', 'directory/inner': 'y' });
  await expect(ops.read(join(root, 'directory'))).rejects.toMatchObject({ code: 'EISDIR' });
  await expect(ops.names(join(root, 'file'))).rejects.toMatchObject({ code: 'ENOTDIR' });
});

test('making a directory tells who made it', async () => {
  const root = await emptyWorkspace();
  expect(await ops.makeDirectory(join(root, 'made'))).toBe(true);
  expect(await ops.makeDirectory(join(root, 'made'))).toBe(false);
  await expect(ops.makeDirectory(join(root, 'absent/made'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

test('only an empty directory is removed', async () => {
  const root = await workspaceWith({ 'full/file': 'x' });
  await mkdir(join(root, 'empty'));
  await ops.removeEmptyDirectory(join(root, 'empty'));
  await ops.removeEmptyDirectory(join(root, 'full'));
  await expect(ops.removeEmptyDirectory(join(root, 'absent'))).resolves.toBeUndefined();
  expect(await everything(root)).toEqual({ full: null, 'full/file': 'x' });
});

test.skipIf(onWindows)(
  'a directory that cannot be removed for another reason is an error',
  async () => {
    const root = await workspaceWith({ file: 'x' });
    await expect(ops.removeEmptyDirectory(join(root, 'file'))).rejects.toMatchObject({
      code: 'ENOTDIR',
    });
  },
);

test('a new file never replaces an existing one', async () => {
  const root = await workspaceWith({ existing: 'old' });
  await expect(ops.writeNew(join(root, 'existing'), content, undefined)).rejects.toMatchObject({
    code: 'EEXIST',
  });
  await ops.writeNew(join(root, 'new'), content, undefined);
  expect(await everything(root)).toEqual({ existing: 'old', new: 'content' });
});

test('removing a file that is already gone is not an error', async () => {
  const root = await workspaceWith({ file: 'x' });
  await ops.remove(join(root, 'file'));
  await ops.remove(join(root, 'file'));
  expect(await everything(root)).toEqual({});
});

describe.skipIf(onWindows)('permissions', () => {
  let umask: number;
  beforeEach(() => {
    umask = process.umask(0o027);
  });
  afterEach(() => {
    process.umask(umask);
  });

  test('a new file follows the umask, and a replacement keeps the mode whatever the umask', async () => {
    const root = await workspaceWith({ old: 'x' });
    // 権限だけを引き継ぐ。実行する人を切り替える印（0o4000）は引き継がない。
    await chmod(join(root, 'old'), 0o4767);
    const attributes = await ops.attributes(join(root, 'old'));
    expect(attributes).toEqual({ mode: 0o767, uid: process.getuid!(), gid: expect.any(Number) });
    await ops.writeNew(join(root, 'new'), content, undefined);
    await ops.writeNew(join(root, 'replacement'), content, attributes);
    expect((await stat(join(root, 'new'))).mode & 0o777).toBe(0o640);
    expect((await stat(join(root, 'replacement'))).mode & 0o7777).toBe(0o767);
  });

  test.runIf(isRoot)('root does not take over the file of another user or group', async () => {
    const root = await workspaceWith({ user: 'x', group: 'x' });
    await chown(join(root, 'user'), 1234, 0);
    await chown(join(root, 'group'), 0, 2345);
    for (const [name, uid, gid] of [
      ['user', 1234, 0],
      ['group', 0, 2345],
    ] as const) {
      await ops.writeNew(
        join(root, `${name}-new`),
        content,
        await ops.attributes(join(root, name)),
      );
      expect(await stat(join(root, `${name}-new`))).toMatchObject({ uid, gid });
    }
  });
});

test('recognizes a file through a link and propagates link resolution errors', async ({ skip }) => {
  const root = await workspaceWith({ file: 'contents' });
  // Windows では、開発者モードか権限がないとファイルへのリンクを作れない。ほかの失敗は見逃さない。
  const failure: unknown = await symlink(join(root, 'file'), join(root, 'alias'), 'file').catch((error: unknown) => error);
  skip(onWindows && failure instanceof Error && 'code' in failure && failure.code === 'EPERM', 'ファイルへのリンクを作る権限がない');
  expect(failure).toBeUndefined();
  await expect(pointsToFile(join(root, 'alias'))).resolves.toBe(true);
  await symlink(join(root, 'loop'), join(root, 'loop'), 'file');
  await expect(pointsToFile(join(root, 'loop'))).rejects.toHaveProperty('code', 'ELOOP');
});
