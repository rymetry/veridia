import { delimiter, join, resolve } from 'node:path';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { openIndexReader, type IndexReader } from '../src/artifact-store.ts';
import { createGitRunner, type Environment } from '../src/git-settings.ts';
import { canUseIndex } from '../src/git-state.ts';
import { initializeWorkspace } from '../src/index.ts';
import { readReviewWorkspace } from '../src/review-watch.ts';
import { gitEnvironment, removeTree, repositoryWith } from './git.ts';
import { repository } from './review-git-fixtures.ts';
import { emptyWorkspace, type Files } from './workspace.ts';

type Failure = { readonly code: unknown; readonly signal?: string } | null;
type Done = (error: Failure, stdout: Buffer, stderr: Buffer) => void;
type Options = { readonly cwd: string; readonly env: Environment };
type Launch = (file: string, args: readonly string[], options: Options, done: Done) => object;

const launch = vi.hoisted(() => vi.fn<Launch>());
const actual: { execFile?: Launch } = vi.hoisted(() => ({}));
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  actual.execFile = original.execFile as unknown as Launch;
  return { ...original, execFile: launch };
});

const directories = ['first', 'second', 'third'].map((name) => resolve('/', name));
const [first, second, third] = directories.map((directory) => join(directory, 'git'));
const cwd = resolve('/', 'workspace');
const PATH = directories.join(delimiter);

/** 起動したときの結果。文字列の code は、起動できなかった理由を表す。 */
const absent: Failure = { code: 'ENOENT' };
const end = vi.fn<() => void>();
/** ここにないパスは起動できない。関数なら、起動する前に例外を投げる。answer は、答えを返す時期を決める。 */
function install(
  programs: Readonly<Record<string, Failure | (() => never)>>,
  answer: (reply: () => void) => void = (reply) => reply(),
): void {
  launch.mockImplementation((file, args, _options, done) => {
    const program = file in programs ? programs[file]! : absent;
    if (typeof program === 'function') program();
    else answer(() => done(program, Buffer.from(`${file} ${args.join(' ')}`), Buffer.alloc(0)));
    return { stdin: { end } };
  });
}
const launched = () => launch.mock.calls.map(([file]) => file);

beforeEach(() => {
  launch.mockReset();
  end.mockReset();
});

test('the entries that do not have Git are tried only by the first question', async () => {
  install({ [second!]: null, [third!]: null });
  const run = createGitRunner(cwd, { PATH });
  expect((await run(['one']))?.output.toString()).toBe(`${second} one`);
  const answers = await Promise.all([run(['two']), run(['three'])]);
  expect(answers.map((answer) => answer?.output.toString())).toEqual([
    `${second} two`,
    `${second} three`,
  ]);
  expect(launched()).toEqual([first, second, second, second]);
});

test.each(['ENOENT', 'EACCES'])(
  'a Git that can no longer be started is not replaced by another one: %s',
  async (code) => {
    install({ [second!]: null, [third!]: null });
    const run = createGitRunner(cwd, { PATH });
    expect(await run(['one'])).toMatchObject({ code: 0 });
    install({ [first!]: null, [second!]: { code }, [third!]: null });
    expect(await run(['two'])).toBeUndefined();
    expect(await run(['three'])).toBeUndefined();
    expect(launched()).toEqual([first, second, second, second]);
  },
);

test('a question that no entry can answer leaves the search open', async () => {
  install({});
  const run = createGitRunner(cwd, { PATH });
  expect(await run(['one'])).toBeUndefined();
  install({ [third!]: null });
  expect(await run(['two'])).toMatchObject({ code: 0 });
  expect(launched()).toEqual([first, second, third, first, second, third]);
});

test('questions asked together before Git is found share one search', async () => {
  // 答えを遅らせ、最初の候補の結果が分かる前に、両方の問いを届かせる。
  install({ [second!]: null, [third!]: null }, setImmediate);
  const run = createGitRunner(cwd, { PATH });
  const answers = await Promise.all([run(['one']), run(['two'])]);
  expect(answers.map((answer) => answer?.output.toString())).toEqual([
    `${second} one`,
    `${second} two`,
  ]);
  expect(launched()).toEqual([first, second, second]);
});

test('questions asked together share one failed search, and a later one searches again', async () => {
  install({}, setImmediate);
  const run = createGitRunner(cwd, { PATH });
  expect(await Promise.all([run(['one']), run(['two'])])).toEqual([undefined, undefined]);
  expect(launched()).toEqual([first, second, third]);
  install({ [third!]: null }, setImmediate);
  expect((await run(['three']))?.output.toString()).toBe(`${third} three`);
  expect(launched()).toEqual([first, second, third, first, second, third]);
});

test.each<[string, NonNullable<Failure>]>([
  ['exits with 1', { code: 1 }],
  ['exits with 128', { code: 128 }],
  ['is stopped by a signal', { code: null, signal: 'SIGTERM' }],
])('the first Git that starts is kept, although it %s', async (_, failure) => {
  install({ [first!]: failure, [second!]: null });
  const run = createGitRunner(cwd, { PATH });
  for (const question of ['one', 'two']) {
    const answer = await run([question]);
    expect(answer?.code).toBe(failure.code);
    expect(answer?.output.toString()).toBe(`${first} ${question}`);
  }
  expect(launched()).toEqual([first, first]);
});

test('an entry that throws before it starts is passed over, and the next Git is kept', async () => {
  const refuse = () => {
    throw Object.assign(new Error('spawn ENOTDIR'), { code: 'ENOTDIR' });
  };
  install({ [first!]: refuse, [second!]: null, [third!]: null });
  const run = createGitRunner(cwd, { PATH });
  expect(await run(['one'])).toMatchObject({ code: 0 });
  expect(await run(['two'])).toMatchObject({ code: 0 });
  expect(launched()).toEqual([first, second, second]);
  install({ [second!]: refuse, [third!]: null });
  expect(await run(['three'])).toBeUndefined();
  expect(launched()).toEqual([first, second, second, second]);
});

test('every start gets the environment without the remains of a hook, and no input', async () => {
  install({ [second!]: null });
  const env = { PATH, HOME: '/home/user', GIT_CONFIG_NOSYSTEM: '1' };
  const remains = { GIT_DIR: '/other', GIT_INDEX_FILE: '/other', GIT_NO_LAZY_FETCH: '0' };
  const run = createGitRunner(cwd, { ...env, ...remains });
  await run(['one']);
  await run(['two']);
  expect(launched()).toEqual([first, second, second]);
  for (const [, , options] of launch.mock.calls) {
    expect(options).toMatchObject({ cwd });
    expect(options.env).toStrictEqual({ ...env, GIT_NO_LAZY_FETCH: '1' });
  }
  expect(end).toHaveBeenCalledTimes(3);
});

test('each operation searches its own PATH, whatever another one found', async () => {
  install({ [first!]: null, [second!]: null });
  const one = createGitRunner(cwd, { PATH });
  const other = createGitRunner(cwd, { Path: directories.slice(1).join(delimiter) });
  const again = createGitRunner(cwd, { PATH });
  await one(['one']);
  await other(['other']);
  install({ [second!]: null, [third!]: null });
  await again(['again']);
  await other(['other']);
  expect(launched()).toEqual([first, second, first, second, second]);
});

async function temporaryDirectory(): Promise<string> {
  const directory = await emptyWorkspace();
  onTestFinished(() => removeTree(directory));
  return directory;
}

async function temporaryRepository(files: Files): Promise<string> {
  const root = await repositoryWith(files);
  onTestFinished(() => removeTree(root));
  return root;
}

/** git の前に、git のないディレクトリを置いた環境。 */
async function behindAbsent(env: Environment) {
  const directory = await temporaryDirectory();
  const searched = { ...env, PATH: [directory, env.PATH].join(delimiter) };
  return { env: searched, missing: join(directory, 'git') };
}

/** 空振りが1回だけで、起動できた問いの中に questions がすべてあるか。 */
function expectOneMiss(missing: string, ...questions: readonly string[]): void {
  expect(launched().filter((file) => file === missing)).toHaveLength(1);
  const asked = launch.mock.calls.filter(([file]) => file !== missing).flatMap(([, args]) => args);
  expect(asked).toEqual(expect.arrayContaining([...questions]));
}

test('initialization passes over an entry without Git once, before and after it writes', async () => {
  const root = await temporaryRepository({});
  const { env, missing } = await behindAbsent(gitEnvironment(await temporaryDirectory()));
  launch.mockImplementation(actual.execFile!);
  const { git } = await initializeWorkspace(root, env, Buffer.from('x'));
  expect(Object.values(git)).toEqual(['effective', 'effective', 'effective', 'effective']);
  // crlf は書く前、ident は書いた後にだけ尋ねる。
  expectOneMiss(missing, 'crlf', 'ident');
});

test('the check before the index is used passes over an entry without Git once', async () => {
  const root = await temporaryRepository({ '.gitignore': '/.veridia/**\n' });
  const { env, missing } = await behindAbsent(gitEnvironment(await temporaryDirectory()));
  launch.mockImplementation(actual.execFile!);
  const paths = ['.veridia/index.sqlite'];
  expect(await canUseIndex(root, env, await openIndexReader(root), paths)).toBe(true);
  expectOneMiss(missing, 'rev-parse', 'ls-files', 'check-ignore');
});

test('a review passes over an entry without Git once, until it has read the code', async () => {
  const repo = await repository({ 'src/a.ts': 'a' });
  repo.commit();
  const { env, missing } = await behindAbsent(repo.env);
  Object.assign(repo.env, env);
  launch.mockImplementation(actual.execFile!);
  expect((await repo.review('gate1+2')).reviewHash).toMatch(/^[0-9a-f]{64}$/);
  expectOneMiss(missing, '--show-toplevel', 'cat-file', 'hash-object');
});

type Operation = (root: string, env: Environment, reader: IndexReader) => Promise<unknown>;

test.each<[string, Operation]>([
  ['initialization', (root, env) => initializeWorkspace(root, env, Buffer.from('x'))],
  [
    'the check before the index is used',
    (root, env, reader) => canUseIndex(root, env, reader, ['.veridia/index.sqlite']),
  ],
  ['a review', (root, env) => readReviewWorkspace(root, env, false, [], [])],
])('%s keeps the PATH and HOME it was called with', async (_, start) => {
  const root = await temporaryRepository({});
  const reader = await openIndexReader(root);
  const [home, other] = [await temporaryDirectory(), await temporaryDirectory()];
  const env: Record<string, string | undefined> = { ...gitEnvironment(home) };
  const found = join(env.PATH!.split(delimiter)[0]!, 'git');
  launch.mockImplementation(actual.execFile!);
  const operation = start(root, env, reader);
  Object.assign(env, { PATH: other, HOME: other });
  await operation;
  expect(launched().length).toBeGreaterThan(1);
  expect(new Set(launched())).toEqual(new Set([found]));
  const homes = launch.mock.calls.map(([, , options]) => options.env.HOME);
  expect(new Set(homes)).toEqual(new Set([home]));
});
