import { expect, test, vi } from 'vitest';
import { applicableByteSettings } from '../src/git-settings.ts';
import { inspectGitSettings } from '../src/index.ts';

// 何を聞いても、出力せずに成功する Git。Windows では、そう動くプログラムを用意しにくいので、起動の入口を差し替える。
vi.mock('node:child_process', () => ({
  execFile: (...args: unknown[]) => {
    const done = args.at(-1) as (error: null, stdout: string) => void;
    done(null, '');
  },
}));

const env = { PATH: process.cwd() };

test('a Git that says nothing is not taken for an answer, although it succeeds', async () => {
  expect(await inspectGitSettings('anywhere', env)).toEqual({
    localFilesIgnored: 'unverified',
    artifactsIncluded: 'unverified',
    generatedCollapsed: 'unverified',
    bytesPreserved: 'unverified',
  });
  expect(await applicableByteSettings('anywhere', env)).toEqual([]);
});
