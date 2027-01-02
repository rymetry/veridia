import type { ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { beforeEach, expect, test, vi } from 'vitest';
import { openIndexReader } from '../src/artifact-store.ts';
import { canUseIndex } from '../src/git-state.ts';
import {
  createGitRunner,
  inspectGitSettings,
  UNVERIFIED,
  type GitSettings,
} from '../src/git-settings.ts';
import { initializeWorkspace } from '../src/index.ts';
import { gitEnvironment, repositoryWith, stateOf } from './git.ts';
import { everything } from './workspace.ts';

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
      const answer = isAbsent ? ([failure, ''] as const) : alter(args, failure, String(stdout));
      done(...answer);
    });
    started.push(child);
    return child;
  };
  return { ...original, execFile };
});

const EFFECTIVE = {
  localFilesIgnored: 'effective',
  artifactsIncluded: 'effective',
  generatedCollapsed: 'effective',
  bytesPreserved: 'effective',
};
const inspect = (root: string) =>
  inspectGitSettings(createGitRunner(root, gitEnvironment()), {
    prefix: '',
    ignoresCase: false,
    isWorkspace: async () => true,
  });
const effectiveRepository = () =>
  repositoryWith({
    '.gitignore': '/.veridia/**\n.veridia-tmp-*\n',
    '.gitattributes': '/qa/generated/** linguist-generated\n/qa/** -text\n',
  });

/** args のどこかに name を含む問いにだけ、error と stdout で答える Git。 */
function answerTo(name: string, ...answer: Answer): void {
  alter.mockImplementation((args, ...original) => (args.includes(name) ? answer : original));
}

beforeEach(() => {
  alter.mockReset();
  alter.mockImplementation((_, ...answer) => answer);
});

test.each<[string, (error: Failure, stdout: string) => Answer, Partial<GitSettings>?]>([
  ['says nothing, although it succeeds', () => [null, '']],
  // 開発ツールを入れていない macOS の git は、使えないことを stderr だけに伝えて 1 を返す。
  ['only says that it cannot be used', () => [{ code: 1 }, '']],
  // check-ignore だけは、該当するパスがないときも 1 を返す。
  [
    'fails after it answered',
    (_, stdout) => [{ code: 1 }, stdout],
    { artifactsIncluded: 'effective' },
  ],
  // 1つ目のパスについての答えは、1行か、パス、属性名、値の3つ。
  [
    'answers only a part',
    (error, stdout) => [error, /^(?:[^\0]*\0){3}|^.*\n/.exec(stdout)?.[0] ?? stdout],
  ],
])('a Git that %s is not taken for an answer', async (_, answer, answered) => {
  const root = await effectiveRepository();
  expect(await inspect(root)).toEqual(EFFECTIVE);
  expect(await stateOf(root)).toBeDefined();
  alter.mockImplementation((_command, error, stdout) => answer(error, stdout));
  expect(await inspect(root)).toEqual({ ...UNVERIFIED, ...answered });
  expect(await stateOf(root)).toBeUndefined();
});

// 入力を待つラッパーは、Windows では用意しにくい。
test('Git is told that it gets no input', async () => {
  const root = await effectiveRepository();
  started.length = 0;
  await inspect(root);
  expect(started.length).toBeGreaterThan(0);
  expect(started.filter(({ stdin }) => !stdin?.writableEnded)).toEqual([]);
});

const LOCAL_UNVERIFIED = { localFilesIgnored: 'unverified' };
const IGNORE_UNVERIFIED = { ...LOCAL_UNVERIFIED, artifactsIncluded: 'unverified' };
const ATTRIBUTES_UNVERIFIED = { generatedCollapsed: 'unverified', bytesPreserved: 'unverified' };
test.each([
  ['ls-files', { code: 128 }, LOCAL_UNVERIFIED],
  ['.veridia/index.sqlite', { code: 128 }, LOCAL_UNVERIFIED],
  ['check-ignore', { code: 128 }, IGNORE_UNVERIFIED],
  ['check-ignore', null, IGNORE_UNVERIFIED],
  ['check-attr', { code: 128 }, ATTRIBUTES_UNVERIFIED],
] as const)(
  'a single question that Git does not answer leaves only what depends on it open: %s, %j',
  async (silent, error, unverified) => {
    const root = await effectiveRepository();
    answerTo(silent, error, '');
    expect(await inspect(root)).toEqual({ ...EFFECTIVE, ...unverified });
  },
);

const initialize = (root: string) => initializeWorkspace(root, gitEnvironment(), Buffer.from('x'));

// 足してよいかが分からないまま足した設定は、効いていても、確かめられたとは言わない。
test.each([
  ['crlf', { code: 128 }, ''],
  ['crlf', null, 'qa/project.yaml\0text\0unset\0'],
] as const)(
  'when Git does not tell what the user decided about attributes, they are unverified: %s, %j',
  async (name, error, stdout) => {
    const root = await repositoryWith({ 'child/.gitattributes': '/qa/** -text\n' });
    answerTo(name, error, stdout);
    const { files, git } = await initialize(join(root, 'child'));
    expect(files.map(({ path }) => path)).toEqual([
      '.gitignore',
      '.gitattributes',
      'qa/project.yaml',
    ]);
    expect(git).toEqual({
      ...EFFECTIVE,
      generatedCollapsed: 'unverified',
      bytesPreserved: 'unverified',
    });
  },
);

test.each([
  ['core.ignorecase', { code: 128 }],
  ['--full-name', { code: 128 }],
] as const)(
  'when Git does not tell what it records, nothing is written: %s',
  async (name, error) => {
    const root = await repositoryWith({ '.gitignore': 'mine\n' });
    answerTo(name, error, '');
    await expect(initialize(root)).rejects.toMatchObject({
      code: 'WORKSPACE_CONFLICT',
      message:
        'Git に何が記録されているかを読めません。git status が動くようにしてから、もう一度実行してください。',
    });
    expect(await everything(root)).toEqual({ '.gitignore': 'mine\n' });
  },
);

test('a Git without the setting that ignores case tells the cases apart', async () => {
  const root = await repositoryWith({});
  answerTo('core.ignorecase', { code: 1 }, '');
  expect((await stateOf(root))?.place.ignoresCase).toBe(false);
});

test.each(['rev-parse', 'config', 'ls-files', 'check-ignore'])(
  'disables index writes when Git cannot answer %s',
  async (command) => {
    const root = await effectiveRepository();
    const reader = await openIndexReader(root);
    const paths = ['.veridia/index.lock', '.veridia/index.sqlite'];
    expect(await canUseIndex(root, gitEnvironment(), reader, paths)).toBe(true);
    answerTo(command, { code: 128 }, '');
    expect(await canUseIndex(root, gitEnvironment(), reader, paths)).toBe(false);
  },
);

test('does not substitute one ignored path for a different path', async () => {
  const root = await effectiveRepository();
  const reader = await openIndexReader(root);
  const paths = ['.veridia/index.lock', '.veridia/index.sqlite'];
  answerTo('check-ignore', null, '.veridia/index.lock\n.veridia/index.lock\n');
  expect(await canUseIndex(root, gitEnvironment(), reader, paths)).toBe(false);
});
