import { beforeEach, expect, test, vi } from 'vitest';
import { applicableByteSettings } from '../src/git-settings.ts';
import { inspectGitSettings } from '../src/index.ts';
import { gitEnvironment, repositoryWith } from './git.ts';

type Done = (error: { code: number } | null, stdout: string) => void;

// 一部の問いにだけ失敗する Git。Windows では、そう動くプログラムを用意しにくいので、起動の入口を差し替える。
const answer = vi.hoisted(() => vi.fn<(command: readonly string[], done: Done) => boolean>());
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const execFile = (file: string, args: readonly string[], options: object, done: Done) => {
    if (!answer(args, done)) original.execFile(file, args, options, done as never);
  };
  return { ...original, execFile };
});

beforeEach(() => {
  answer.mockReset();
});

test('a Git that says nothing is not taken for an answer, although it succeeds', async () => {
  answer.mockImplementation((_, done) => {
    done(null, '');
    return true;
  });
  const env = { PATH: process.cwd() };
  expect(await inspectGitSettings('anywhere', env)).toEqual({
    localFilesIgnored: 'unverified',
    artifactsIncluded: 'unverified',
    generatedCollapsed: 'unverified',
    bytesPreserved: 'unverified',
  });
  expect(await applicableByteSettings('anywhere', env)).toEqual([]);
  expect(answer).toHaveBeenCalled();
});

test('a failure to list the tracked files does not mean that there are none', async () => {
  const root = await repositoryWith({
    '.gitignore': '/.veridia/**\n.veridia-tmp-*\n',
    '.gitattributes': '/qa/generated/** linguist-generated\n/qa/** -text\n',
  });
  const settings = { generatedCollapsed: 'effective', bytesPreserved: 'effective' };
  expect(await inspectGitSettings(root, gitEnvironment())).toEqual({
    ...settings,
    localFilesIgnored: 'effective',
    artifactsIncluded: 'effective',
  });
  answer.mockImplementation(([command], done) => {
    if (command !== 'ls-files') return false;
    done({ code: 128 }, '');
    return true;
  });
  expect(await inspectGitSettings(root, gitEnvironment())).toEqual({
    ...settings,
    localFilesIgnored: 'unverified',
    artifactsIncluded: 'unverified',
  });
});
