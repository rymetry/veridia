import type { ChildProcess } from 'node:child_process';
import { beforeEach, expect, test, vi } from 'vitest';
import {
  applicableByteSettings,
  findRecordedVariants,
  inspectGitSettings,
} from '../src/git-settings.ts';
import { initializeWorkspace } from '../src/index.ts';
import { gitEnvironment, repositoryWith } from './git.ts';

type Failure = { readonly code: number | string } | null;
type Answer = readonly [Failure, string];

// 一部の問いにだけ失敗する Git。Windows では、そう動くプログラムを用意しにくいので、本物の答えを差し替える。
const alter = vi.hoisted(() => vi.fn<(command: readonly string[], ...answer: Answer) => Answer>());
const started: ChildProcess[] = vi.hoisted(() => []);
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  type Done = (...answer: Answer) => void;
  const execFile = (file: string, args: readonly string[], options: object, done: Done) => {
    const child = original.execFile(file, args, options, (error, stdout) => {
      const failure = error as Failure;
      // PATH のこの項目に Git がなければ、そのまま伝える。
      const isAbsent = typeof failure?.code === 'string';
      done(...(isAbsent ? ([failure, ''] as const) : alter(args, failure, String(stdout))));
    });
    started.push(child);
    return child;
  };
  return { ...original, execFile };
});

const UNVERIFIED = {
  localFilesIgnored: 'unverified',
  artifactsIncluded: 'unverified',
  generatedCollapsed: 'unverified',
  bytesPreserved: 'unverified',
};
const EFFECTIVE = {
  localFilesIgnored: 'effective',
  artifactsIncluded: 'effective',
  generatedCollapsed: 'effective',
  bytesPreserved: 'effective',
};
const effectiveRepository = () =>
  repositoryWith({
    '.gitignore': '/.veridia/**\n.veridia-tmp-*\n',
    '.gitattributes': '/qa/generated/** linguist-generated\n/qa/** -text\n',
  });

beforeEach(() => {
  alter.mockReset();
  alter.mockImplementation((_, ...answer) => answer);
});

test.each<[string, (error: Failure, stdout: string) => Answer]>([
  ['says nothing, although it succeeds', () => [null, '']],
  ['fails after it answered', (_, stdout) => [{ code: 128 }, stdout]],
  // 1つのパスについての答えは、パス、属性名、値の3つ。
  [
    'answers only a part',
    (error, stdout) => [error, `${stdout.split('\0').slice(0, 3).join('\0')}\0`],
  ],
])('a Git that %s is not taken for an answer', async (_, answer) => {
  const root = await effectiveRepository();
  expect(await inspectGitSettings(root, gitEnvironment())).toEqual(EFFECTIVE);
  expect(await applicableByteSettings(root, gitEnvironment())).toHaveLength(10);
  alter.mockImplementation((_command, error, stdout) => answer(error, stdout));
  expect(await inspectGitSettings(root, gitEnvironment())).toEqual(UNVERIFIED);
  expect(await applicableByteSettings(root, gitEnvironment())).toBeUndefined();
});

// 入力を待つラッパーは、Windows では用意しにくい。
test('Git is told that it gets no input', async () => {
  const root = await effectiveRepository();
  started.length = 0;
  await inspectGitSettings(root, gitEnvironment());
  expect(started.length).toBeGreaterThan(0);
  expect(started.filter(({ stdin }) => !stdin?.writableEnded)).toEqual([]);
});

test.each(['ls-files', 'check-ignore'])(
  'a single question that fails does not mean that nothing was found: %s',
  async (failing) => {
    const root = await effectiveRepository();
    alter.mockImplementation(([command], ...answer) =>
      command === failing ? [{ code: 128 }, ''] : answer,
    );
    expect(await inspectGitSettings(root, gitEnvironment())).toEqual({
      ...EFFECTIVE,
      localFilesIgnored: 'unverified',
      artifactsIncluded: 'unverified',
    });
  },
);

// 実行した人だけの設定で保たれていることもあるので、保たれていても、確かめられたとは言わない。
test.each([
  ['the attributes', '-c', ''],
  ['the attributes, although they are effective', '-c', '/qa/** -text\n'],
  ['the recorded names', 'ls-files -z', ''],
  ['whether it ignores case', 'config', ''],
])(
  'when only a question before the first write fails, the bytes cannot be told: %s',
  async (_, failing, attributes) => {
    const root = await repositoryWith({ '.gitattributes': attributes });
    alter.mockImplementation((args, ...answer) =>
      args.join(' ').startsWith(failing) ? [{ code: 128 }, ''] : answer,
    );
    const { files, git } = await initializeWorkspace(root, gitEnvironment(), Buffer.from('x'));
    expect(files.map(({ path }) => path)).toEqual([
      '.gitignore',
      '.gitattributes',
      'qa/project.yaml',
    ]);
    expect(git).toEqual({ ...EFFECTIVE, bytesPreserved: 'unverified' });
  },
);

test('a Git without the setting that ignores case tells the cases apart', async () => {
  const root = await repositoryWith({});
  alter.mockImplementation(([command], ...answer) =>
    command === 'config' ? [{ code: 1 }, ''] : answer,
  );
  expect(await findRecordedVariants(root, gitEnvironment())).toEqual([]);
});
