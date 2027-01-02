import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { git, gitEnvironment, openAs, readStandardNames, repositoryWith, stateOf } from './git.ts';
import { emptyWorkspace, put, workspaceWith } from './workspace.ts';

const ARTIFACTS = await readStandardNames();
const linesIn = (settings?: readonly { readonly lines: readonly string[] }[]) =>
  settings?.flatMap(({ lines }) => lines);

// 改行の設定

const EVERY_LINE = [
  '/project.yaml -text',
  '/features/** -text',
  '/exploratory/** -text',
  '/questions/** -text',
  '/defects/** -text',
  '/incompleteness/** -text',
  '/decisions/** -text',
  '/generated/proofs/** -text',
  '/generated/briefs/** -text',
  '/generated/specs/** -text',
];
async function linesFor(root: string): Promise<readonly string[] | undefined> {
  const state = await stateOf(root);
  return linesIn(state?.attributes?.bytes);
}

test.each([
  '',
  '* text=auto',
  '* text=auto eol=lf',
  '* -text',
  '*.txt text',
  '*.yaml diff=yaml',
  '* -crlf',
  '* text=auto crlf',
])(
  'line ending conversion is turned off for every artifact when the user left it to Git: %j',
  async (attributes) => {
    const root = await repositoryWith({ '.gitattributes': `${attributes}\n` });
    expect(await linesFor(root)).toEqual(EVERY_LINE);
  },
);

test.each([
  '*.md text',
  '*.md eol=lf',
  '*.md text=auto\nqa/**/*.md text eol=crlf',
  '*.md text=input',
  '*.md crlf',
  '*.md crlf=input',
  '*.md text -crlf',
])('line endings that the user chose are left alone: %j', async (attributes) => {
  const root = await repositoryWith({ '.gitattributes': `${attributes}\n` });
  const chosen = [
    '/exploratory/** -text',
    '/generated/briefs/** -text',
    '/generated/specs/** -text',
  ];
  expect(await linesFor(root)).toEqual(EVERY_LINE.filter((line) => !chosen.includes(line)));
});

test.each(['qa/project.yaml', ...ARTIFACTS].map((pattern, index) => [pattern, EVERY_LINE[index]!]))(
  'line endings that the user chose by the standard name are left alone: %s',
  async (pattern, line) => {
    const root = await repositoryWith({ '.gitattributes': `${pattern} text eol=crlf\n` });
    expect(await linesFor(root)).toEqual(EVERY_LINE.filter((other) => other !== line));
  },
);

test('line endings that only the person who runs it chose do not change what everyone shares', async () => {
  const home = await workspaceWith({ 'config/git/attributes': '*.md text\n' });
  const state = await stateOf(await repositoryWith({}), gitEnvironment(home));
  expect(linesIn(state?.attributes?.bytes)).toEqual(EVERY_LINE);
});

test('without a repository, there is no answer about the line endings', async () => {
  expect(await linesFor(await emptyWorkspace())).toBeUndefined();
});

test('when the user chose every line ending, there is nothing to turn off', async () => {
  expect(await linesFor(await repositoryWith({ '.gitattributes': '* text\n' }))).toEqual([]);
});

// 上のディレクトリの指定

const COLLAPSED = ['/qa/generated/** linguist-generated=true'];

/** 最上位から2つ下にあるワークスペースに足す、折りたたみの行。 */
async function collapseBelow(attributes: string, env = gitEnvironment()) {
  const root = await repositoryWith({ 'a/b/README.md': '', '.gitattributes': `${attributes}\n` });
  const state = await stateOf(join(root, 'a/b'), env);
  return linesIn(state?.attributes?.collapse);
}

test.each(ARTIFACTS.filter((pattern) => pattern.startsWith('qa/generated/')))(
  'files that a directory above expands are not collapsed: %s',
  async (pattern) => {
    for (const value of ['linguist-generated=false', '-linguist-generated']) {
      expect(await collapseBelow(`a/b/${pattern} ${value}`)).toEqual([]);
    }
  },
);

test.each([
  'a/b/qa/generated/** linguist-generated',
  'a/b/qa/generated/** linguist-generated=true',
  'a/b/qa/generated/** text',
  // 生成物ではないファイル。
  '*.yaml linguist-generated=false',
])('files that a directory above does not expand are collapsed: %s', async (line) => {
  expect(await collapseBelow(line)).toEqual(COLLAPSED);
});

test('files that the person who runs it expands are collapsed for everyone else', async () => {
  const home = await workspaceWith({ 'config/git/attributes': '*.md -linguist-generated\n' });
  expect(await collapseBelow('', gitEnvironment(home))).toEqual(COLLAPSED);
});

test('at the top of the repository, the line is added in front of the ones that win over it', async () => {
  const attributes = 'qa/generated/briefs/** linguist-generated=false\n';
  const root = await repositoryWith({ '.gitattributes': attributes });
  const state = await stateOf(root);
  expect(linesIn(state?.attributes?.collapse)).toEqual(COLLAPSED);
});

// 記録されているもの

test('only the standard names of the workspace are read from what Git records', async () => {
  const root = await repositoryWith({});
  // 一度に受け取れる長さの既定の上限（1 MiB）を超える。
  const long = Array.from({ length: 6000 }, (_, index) => `a/b/qa/${index}${'x'.repeat(200)}`);
  const below = ['a/b/src/x', 'a/b/qa-old/x', 'a/b/src/qa/x'];
  const others = ['.gitignore', 'a/qa/x', 'a/B/qa/x', 'a/c/qa/x', 'lib/a/b/qa/x', ...below];
  const paths = [...others, ...long, 'a/b/.gitignore', 'a/b/qa/line\nbreak'];
  const entries = paths.map((path) => `100644 ${'1'.repeat(40)}\t${path}\0`);
  // Windows の Git は、これを外さないと、改行のある名前を記録しない。
  git(root, 'config', 'core.protectNTFS', 'false');
  const command = ['update-index', '-z', '--index-info'];
  const externalIndex = join(await emptyWorkspace(), 'index');
  vi.stubEnv('GIT_INDEX_FILE', externalIndex);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  execFileSync('git', command, { cwd: root, env: gitEnvironment(), input: entries.join('') });
  expect(existsSync(externalIndex)).toBe(false);
  await put(root, { 'a/b/README.md': '' });
  const readRecorded = async () => (await stateOf(join(root, 'a/b')))?.recorded;
  const own = ['.gitignore', ...long.map((path) => path.slice('a/b/'.length)), 'qa/line\nbreak']
    .map((path) => ({ tag: 'H', prefix: 'a/b/', path }))
    .sort((one, other) => (one.path < other.path ? -1 : 1));
  await openAs(root, 'a/B', 'a/b');
  for (const ignoreCase of ['false', 'yes']) {
    git(root, 'config', 'core.ignorecase', ignoreCase);
    expect(await readRecorded()).toEqual([{ tag: 'H', prefix: 'a/B/', path: 'qa/x' }, ...own]);
  }
});

test.each(['false', 'true'])(
  'a directory whose name looks like a pattern does not match others: core.ignorecase=%s',
  async (ignoreCase) => {
    const root = await repositoryWith({ '[ab]/.gitignore': '', 'a/.gitignore': '' });
    git(root, 'config', 'core.ignorecase', ignoreCase);
    git(root, 'add', '.');
    const state = await stateOf(join(root, '[ab]'));
    expect(state?.recorded).toEqual([{ tag: 'H', prefix: '[ab]/', path: '.gitignore' }]);
  },
);

test.each(['.', '.git'])('where there is no working tree, there is no state: %s', async (path) => {
  const root = await repositoryWith({});
  git(root, 'config', 'core.bare', 'true');
  expect(await stateOf(join(root, path))).toBeUndefined();
});
