import type { ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { beforeEach, expect, test, vi } from 'vitest';
import { inspectGitSettings, LOCAL_FILES, UNVERIFIED } from '../src/git-settings.ts';
import { readGitState } from '../src/git-state.ts';
import { initializeWorkspace } from '../src/index.ts';
import { gitEnvironment, repositoryWith } from './git.ts';
import { emptyWorkspace, everything } from './workspace.ts';

type Failure = { readonly code: number | string } | null;
type Answer = readonly [Failure, string];

// 一部の問いにだけ失敗する Git。Windows では、そう動くプログラムを用意しにくいので、本物の答えを差し替える。
const alter = vi.hoisted(() => vi.fn<(command: readonly string[], ...answer: Answer) => Answer>());
const started: ChildProcess[] = vi.hoisted(() => []);
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  type Done = (...answer: [...Answer, stderr: string]) => void;
  type Options = { readonly env?: NodeJS.ProcessEnv };
  const execFile = (file: string, args: readonly string[], options: Options, done: Done) => {
    const child = original.execFile(file, args, options, (error, stdout, stderr) => {
      const failure = error as Failure;
      // PATH のこの項目に Git がなければ、そのまま伝える。
      const isAbsent = typeof failure?.code === 'string';
      const answer = isAbsent ? ([failure, ''] as const) : alter(args, failure, String(stdout));
      // C を指定しなければ、利用者の言葉で理由を伝える Git。
      done(...answer, options.env?.LC_ALL === 'C' ? String(stderr) : 'リポジトリではありません');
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
  inspectGitSettings(root, gitEnvironment(), { prefix: '', ignoresCase: false });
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

test.each<[string, (error: Failure, stdout: string) => Answer]>([
  ['says nothing, although it succeeds', () => [null, '']],
  // 開発ツールを入れていない macOS の git は、使えないことだけを伝えて 1 を返す。
  ['fails after it answered', (_, stdout) => [{ code: 1 }, stdout]],
  // 1つのパスについての答えは、パス、属性名、値の3つ。
  [
    'answers only a part',
    (error, stdout) => [error, `${stdout.split('\0').slice(0, 3).join('\0')}\0`],
  ],
])('a Git that %s is not taken for an answer', async (_, answer) => {
  const root = await effectiveRepository();
  expect(await inspect(root)).toEqual(EFFECTIVE);
  expect(await readGitState(root, gitEnvironment())).toBeDefined();
  alter.mockImplementation((_command, error, stdout) => answer(error, stdout));
  expect(await inspect(root)).toEqual(UNVERIFIED);
  expect(await readGitState(root, gitEnvironment())).toBeUndefined();
});

test('a place without a repository is told, whatever language Git speaks to the user', async () => {
  const env = { ...gitEnvironment(), LC_ALL: 'ja_JP.UTF-8' };
  expect(await readGitState(await emptyWorkspace(), env)).toBeUndefined();
});

// Windows では、引用符を含む名前のディレクトリを作れない。
test('a directory above whose name Git quotes is still told apart', async () => {
  const answers = LOCAL_FILES.map((path) => {
    const pattern = path.startsWith('.veridia/') ? '!*.sqlite*' : '*';
    return `"a\\"b/.gitignore":12:${pattern}\t${path}\n`;
  });
  alter.mockImplementation((args, ...original) => {
    if (args.includes('--show-prefix')) return [null, 'true\na"b/c/\n'];
    return args.includes('-n') ? [null, answers.join('')] : original;
  });
  const { ignore } = (await readGitState(await repositoryWith({}), gitEnvironment())) ?? {};
  expect(ignore?.map(({ lines }) => lines[0])).toEqual([
    '/.veridia-tmp-*',
    '/qa/**/.veridia-tmp-*',
  ]);
});

test('at the top of the repository, no answer about the directories above is needed', async () => {
  answerTo('-n', { code: 128 }, '');
  expect((await readGitState(await repositoryWith({}), gitEnvironment()))?.ignore).toHaveLength(3);
});

// 入力を待つラッパーは、Windows では用意しにくい。
test('Git is told that it gets no input', async () => {
  const root = await effectiveRepository();
  started.length = 0;
  await inspect(root);
  expect(started.length).toBeGreaterThan(0);
  expect(started.filter(({ stdin }) => !stdin?.writableEnded)).toEqual([]);
});

test.each(['ls-files', 'check-ignore'])(
  'a single question that fails does not mean that nothing was found: %s',
  async (failing) => {
    const root = await effectiveRepository();
    answerTo(failing, { code: 128 }, '');
    expect(await inspect(root)).toEqual({
      ...EFFECTIVE,
      localFilesIgnored: 'unverified',
      artifactsIncluded: 'unverified',
    });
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
  ['--no-index', { code: 128 }, ''],
  ['--no-index', null, '::\t.veridia/index.sqlite\n'],
] as const)(
  'when Git does not tell what the user decided to ignore, only that is unverified: %s, %j',
  async (name, error, stdout) => {
    const root = await repositoryWith({ 'child/README.md': '' });
    answerTo(name, error, stdout);
    const { files, git } = await initialize(join(root, 'child'));
    expect(files).toHaveLength(4);
    expect(git).toEqual({ ...EFFECTIVE, localFilesIgnored: 'unverified' });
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
  expect((await readGitState(root, gitEnvironment()))?.place.ignoresCase).toBe(false);
});
