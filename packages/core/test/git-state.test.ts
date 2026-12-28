import { execFileSync } from 'node:child_process';
import { readdir, symlink, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { expect, test } from 'vitest';
import { readGitState } from '../src/git-state.ts';
import { git, gitEnvironment, readStandardNames, repositoryWith } from './git.ts';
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
  const state = await readGitState(root, gitEnvironment());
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
  const state = await readGitState(await repositoryWith({}), gitEnvironment(home));
  expect(linesIn(state?.attributes?.bytes)).toEqual(EVERY_LINE);
});

test('without a repository, there is no answer about the line endings', async () => {
  expect(await linesFor(await emptyWorkspace())).toBeUndefined();
});

test('when the user chose every line ending, there is nothing to turn off', async () => {
  expect(await linesFor(await repositoryWith({ '.gitattributes': '* text\n' }))).toEqual([]);
});

// 上のディレクトリの指定

const CACHE = ['/.veridia/**', '!/.veridia/**/'];
const TEMPORARY = '/.veridia-tmp-*';
const NESTED_TEMPORARY = '/qa/**/.veridia-tmp-*';
const COLLAPSED = '/qa/generated/** linguist-generated=true';

/** 最上位から2つ下にあるワークスペースに足す設定。 */
async function settingsBelow(files: Record<string, string>, env = gitEnvironment()) {
  const root = await repositoryWith({ 'a/b/README.md': '', ...files });
  const state = await readGitState(join(root, 'a/b'), env);
  return {
    ignore: linesIn(state?.ignore),
    attributes: linesIn(state?.attributes?.collapse),
  };
}
const EVERY_SETTING = { ignore: [...CACHE, TEMPORARY, NESTED_TEMPORARY], attributes: [COLLAPSED] };

test.each([
  ['!/a/b/.veridia/**', [TEMPORARY, NESTED_TEMPORARY]],
  ['!*.sqlite-shm', [TEMPORARY, NESTED_TEMPORARY]],
  ['!/a/b/.veridia-tmp-*', [...CACHE, NESTED_TEMPORARY]],
  ['!/a/b/qa/features/.veridia-tmp-*', [...CACHE, TEMPORARY]],
  ['!.veridia-tmp-*', CACHE],
])('a file that a directory above keeps in Git is not ignored: %s', async (pattern, ignore) => {
  expect(await settingsBelow({ '.gitignore': `${pattern}\n` })).toEqual({
    ...EVERY_SETTING,
    ignore,
  });
  const relative = pattern.replace('/a/', '/');
  expect(await settingsBelow({ 'a/.gitignore': `${relative}\n` })).toEqual({
    ...EVERY_SETTING,
    ignore,
  });
});

test.skipIf(process.platform === 'win32').each(['日本 語', 'a"b', 'line\nbreak', 'a:1:b'])(
  'the name of the directory above does not matter: %j',
  async (name) => {
    const root = await repositoryWith({
      [`${name}/.gitignore`]: '!*.sqlite\n',
      [`${name}/child/.gitignore`]: '!.veridia-tmp-*\n',
    });
    const state = await readGitState(join(root, name, 'child'), gitEnvironment());
    expect(linesIn(state?.ignore)).toEqual([TEMPORARY, NESTED_TEMPORARY]);
  },
);

test('patterns that win over the added lines, or say the same, do not hold them back', async () => {
  const everything = '!.veridia-tmp-*\n!*.sqlite\n';
  const home = await workspaceWith({ 'config/git/ignore': everything });
  const own = {
    '.gitignore': '*.sqlite\n.veridia-tmp-*\n',
    'a/b/.gitignore': everything,
    'a/b/qa/.gitignore': everything,
    'a/b/qa/features/.gitignore': everything,
  };
  expect(await settingsBelow(own, gitEnvironment(home))).toEqual(EVERY_SETTING);
  expect(await settingsBelow({}, gitEnvironment(home))).toEqual(EVERY_SETTING);
  const same = { '.gitignore': '*.sqlite*\n.veridia-tmp-*\n' };
  expect(await settingsBelow(same)).toEqual(EVERY_SETTING);
});

test('what only the person who runs it keeps in Git is ignored for everyone else', async () => {
  // 名前の長さは、上のディレクトリの parent/.gitignore と同じ。
  const personal = 'parent/.gitlocals';
  const root = await repositoryWith({
    'parent/child/README.md': '',
    [personal]: '!*.sqlite\n!.veridia-tmp-*\n',
  });
  git(root, 'config', 'core.excludesFile', personal);
  const state = await readGitState(join(root, 'parent/child'), gitEnvironment());
  expect(linesIn(state?.ignore)).toEqual(EVERY_SETTING.ignore);
});

test('a pattern above counts for a file that Git already tracks, and when it is not checked out', async () => {
  const path = 'a/b/.veridia/index.sqlite';
  const root = await repositoryWith({ '.gitignore': `!/${path}\n`, [path]: '' });
  const readIgnore = async () =>
    linesIn((await readGitState(join(root, 'a/b'), gitEnvironment()))?.ignore);
  git(root, 'add', '--force', '.');
  expect(await readIgnore()).toEqual([TEMPORARY, NESTED_TEMPORARY]);
  git(root, 'commit', '-qm', 'files');
  git(root, 'rm', '-q', '--cached', path);
  git(root, 'sparse-checkout', 'set', '--no-cone', '/a/');
  expect(await readdir(root)).toEqual(['.git', 'a']);
  expect(await readIgnore()).toEqual([TEMPORARY, NESTED_TEMPORARY]);
});

test('of the patterns above, the last one that matches counts, checked out or not', async () => {
  const files = { '.gitignore': '!*.sqlite*\n', 'a/.gitignore': '*.sqlite*\n' };
  expect(await settingsBelow(files)).toEqual(EVERY_SETTING);
  const root = await repositoryWith({ 'a/b/README.md': '', ...files });
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'files');
  git(root, 'sparse-checkout', 'set', '--no-cone', '/.gitignore', '/a/b/');
  expect(await readdir(join(root, 'a'))).toEqual(['b']);
  const state = await readGitState(join(root, 'a/b'), gitEnvironment());
  expect(linesIn(state?.ignore)).toEqual(EVERY_SETTING.ignore);
});

// Windows の Git は、つなぎ先のあるディレクトリ（ジャンクション）をリンクとみなさない。
test.skipIf(process.platform === 'win32')(
  'a cache that is a link elsewhere does not hide what the user decided about attributes',
  async () => {
    const root = await repositoryWith({ 'child/README.md': '' });
    for (const cwd of [root, join(root, 'child')]) {
      await symlink(await emptyWorkspace(), join(cwd, '.veridia'));
      const state = await readGitState(cwd, gitEnvironment());
      expect(linesIn(state?.ignore)).toEqual(cwd === root ? EVERY_SETTING.ignore : undefined);
      expect(linesIn(state?.attributes?.bytes)).toEqual(EVERY_LINE);
    }
  },
);

test.each(ARTIFACTS.filter((pattern) => pattern.startsWith('qa/generated/')))(
  'files that a directory above expands are not collapsed: %s',
  async (pattern) => {
    for (const value of ['linguist-generated=false', '-linguist-generated']) {
      expect(await settingsBelow({ '.gitattributes': `a/b/${pattern} ${value}\n` })).toEqual({
        ...EVERY_SETTING,
        attributes: [],
      });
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
  const files = { '.gitattributes': `${line}\n` };
  expect(await settingsBelow(files)).toEqual(EVERY_SETTING);
});

test('files that the person who runs it expands are collapsed for everyone else', async () => {
  const home = await workspaceWith({ 'config/git/attributes': '*.md -linguist-generated\n' });
  expect(await settingsBelow({}, gitEnvironment(home))).toEqual(EVERY_SETTING);
});

test('at the top of the repository, the line is added in front of the ones that win over it', async () => {
  const attributes = 'qa/generated/briefs/** linguist-generated=false\n';
  const root = await repositoryWith({ '.gitattributes': attributes });
  const state = await readGitState(root, gitEnvironment());
  expect(linesIn(state?.attributes?.collapse)).toEqual([COLLAPSED]);
});

// 記録されているもの

test('only the standard names of the workspace are read from what Git records', async () => {
  const root = await repositoryWith({});
  // 一度に受け取れる長さの既定の上限（1 MiB）を超える。
  const long = Array.from({ length: 6000 }, (_, index) => `a/b/qa/${index}${'x'.repeat(200)}`);
  const others = ['.gitignore', 'a/qa/x', 'a/b/src/x', 'a/b/qa-old/x', 'a/B/qa/x', 'lib/a/b/qa/x'];
  const paths = [...others, ...long, 'a/b/.gitignore', 'a/b/qa/line\nbreak'];
  const entries = paths.map((path) => `100644 ${'1'.repeat(40)}\t${path}\0`);
  // Windows の Git は、これを外さないと、改行のある名前を記録しない。
  git(root, 'config', 'core.protectNTFS', 'false');
  const command = ['update-index', '-z', '--index-info'];
  execFileSync('git', command, { cwd: root, input: entries.join('') });
  await put(root, { 'a/b/README.md': '' });
  const readRecorded = async () =>
    (await readGitState(join(root, 'a/b'), gitEnvironment()))?.recorded;
  const own = ['.gitignore', ...long.map((path) => path.slice('a/b/'.length)), 'qa/line\nbreak']
    .map((path) => ({ tag: 'H', prefix: 'a/b/', path }))
    .sort((one, other) => (one.path < other.path ? -1 : 1));
  git(root, 'config', 'core.ignorecase', 'false');
  expect(await readRecorded()).toEqual(own);
  git(root, 'config', 'core.ignorecase', 'yes');
  expect(await readRecorded()).toEqual([{ tag: 'H', prefix: 'a/B/', path: 'qa/x' }, ...own]);
});

test('a directory whose name looks like a pattern does not match others', async () => {
  const root = await repositoryWith({ '[ab]/.gitignore': '', 'a/.gitignore': '' });
  git(root, 'add', '.');
  const state = await readGitState(join(root, '[ab]'), gitEnvironment());
  expect(state?.recorded).toEqual([{ tag: 'H', prefix: '[ab]/', path: '.gitignore' }]);
});

test.each(['.', '.git'])('where there is no working tree, there is no state: %s', async (path) => {
  const root = await repositoryWith({});
  git(root, 'config', 'core.bare', 'true');
  expect(await readGitState(join(root, path), gitEnvironment())).toBeUndefined();
});

test.each([
  ['whose settings are broken', { '.git/config': '[' }],
  ['that belongs to another one that is gone', { '.git': 'gitdir: /absent/.git/worktrees/one' }],
])('a repository %s is not taken for a place without one', async (_, files) => {
  const root = await workspaceWith({ 'qa/README.md': '' });
  if (!('.git' in files)) git(root, 'init', '-q');
  await put(root, files);
  await expect(readGitState(root, gitEnvironment())).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT',
    message:
      'Git に何が記録されているかを読めません。git status が動くようにしてから、もう一度実行してください。',
  });
});

test.skipIf(process.platform === 'win32')(
  'a place without a repository is told in any language',
  async () => {
    const directory = await emptyWorkspace();
    const translated = `#!/bin/sh
[ "$LC_ALL" = C ] && PATH="\${PATH#*:}" exec git "$@"
echo 'fatal: git リポジトリではありません' >&2
exit 128
`;
    await writeFile(join(directory, 'git'), translated, { mode: 0o755 });
    const { PATH, ...env } = gitEnvironment();
    const japanese = { ...env, LC_ALL: 'ja_JP.UTF-8', PATH: [directory, PATH].join(delimiter) };
    expect(await readGitState(await emptyWorkspace(), japanese)).toBeUndefined();
  },
);
