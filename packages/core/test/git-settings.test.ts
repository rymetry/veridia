import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { applicableByteSettings } from '../src/git-settings.ts';
import { inspectGitSettings, type GitSettings } from '../src/index.ts';
import { git, gitEnvironment } from './git.ts';
import { emptyWorkspace, put, workspaceWith } from './workspace.ts';

const SETTINGS = {
  '.gitignore': '/.veridia/**\n/.veridia-tmp-*\n/qa/**/.veridia-tmp-*\n',
  '.gitattributes': '/qa/generated/** linguist-generated=true\n/qa/** -text\n',
};
const EFFECTIVE: GitSettings = {
  localFilesIgnored: 'effective',
  artifactsIncluded: 'effective',
  generatedCollapsed: 'effective',
  bytesPreserved: 'effective',
};
const UNVERIFIED: GitSettings = {
  localFilesIgnored: 'unverified',
  artifactsIncluded: 'unverified',
  generatedCollapsed: 'unverified',
  bytesPreserved: 'unverified',
};
/** 成果物の置き場所と、そこに置くファイルの拡張子。 */
const ARTIFACTS = [
  'qa/features/*.yaml',
  'qa/exploratory/*.md',
  'qa/questions/*.yaml',
  'qa/defects/*.yaml',
  'qa/incompleteness/*.yaml',
  'qa/decisions/*.yaml',
  'qa/generated/proofs/*.proof.json',
  'qa/generated/briefs/*.brief.md',
  'qa/generated/specs/*.scenarios.md',
];

/** 効いている設定の後ろに、利用者の行を足したリポジトリ。 */
async function repositoryWith(ignore: string, attributes = ''): Promise<string> {
  const root = await workspaceWith({
    '.gitignore': `${SETTINGS['.gitignore']}${ignore}\n`,
    '.gitattributes': `${SETTINGS['.gitattributes']}${attributes}\n`,
  });
  git(root, 'init', '-q');
  return root;
}

test('settings that nothing overrides are effective', async () => {
  expect(await inspectGitSettings(await repositoryWith(''), gitEnvironment())).toEqual(EFFECTIVE);
});

test.each([
  '!*.sqlite',
  '!*.sqlite-wal',
  '!*.sqlite-shm',
  '!/.veridia-tmp-*',
  '!/qa/.veridia-tmp-*',
  ...ARTIFACTS.map((pattern) => `!/${pattern.slice(0, pattern.lastIndexOf('/'))}/.veridia-tmp-*`),
])('a local file that a user pattern brings back is reported: %s', async (pattern) => {
  expect(await inspectGitSettings(await repositoryWith(pattern), gitEnvironment())).toEqual({
    ...EFFECTIVE,
    localFilesIgnored: 'overridden',
  });
});

test('a cache that Git already tracks is reported, although it is ignored', async () => {
  const root = await repositoryWith('');
  await put(root, { '.veridia/index.sqlite': '' });
  git(root, 'add', '--force', '.veridia');
  expect(await inspectGitSettings(root, gitEnvironment())).toEqual({
    ...EFFECTIVE,
    localFilesIgnored: 'overridden',
  });
});

test.each(['.gitignore', '.gitattributes', '/qa/.gitattributes', '/qa/project.yaml', ...ARTIFACTS])(
  'an artifact or a settings file that a user pattern ignores is reported: %s',
  async (pattern) => {
    expect(await inspectGitSettings(await repositoryWith(pattern), gitEnvironment())).toEqual({
      ...EFFECTIVE,
      artifactsIncluded: 'overridden',
    });
  },
);

test.each(ARTIFACTS.filter((pattern) => pattern.startsWith('qa/generated/')))(
  'a generated file that a user pattern expands is reported: %s',
  async (pattern) => {
    const root = await repositoryWith('', `${pattern} linguist-generated=false`);
    expect(await inspectGitSettings(root, gitEnvironment())).toEqual({
      ...EFFECTIVE,
      generatedCollapsed: 'overridden',
    });
  },
);

test.each([
  ...['qa/project.yaml', ...ARTIFACTS].map((pattern) => `${pattern} text`),
  'qa/features/* !text',
  'qa/features/* text=auto',
  'qa/features/* ident',
  'qa/features/* filter=lfs',
  'qa/features/* working-tree-encoding=UTF-16LE',
])('a user pattern that lets Git change the bytes is reported: %s', async (attributes) => {
  const root = await repositoryWith('', attributes);
  expect(await inspectGitSettings(root, gitEnvironment())).toEqual({
    ...EFFECTIVE,
    bytesPreserved: 'overridden',
  });
});

test.each([
  'qa/generated/** linguist-generated',
  'qa/features/* -ident -filter -working-tree-encoding',
  'qa/features/* diff=yaml',
  'docs/** text linguist-generated=false',
])('a user pattern with the same or no effect is not reported: %s', async (attributes) => {
  const root = await repositoryWith('', attributes);
  expect(await inspectGitSettings(root, gitEnvironment())).toEqual(EFFECTIVE);
});

test('the settings of the person who runs it count, and a repository named by the environment does not', async () => {
  const home = await workspaceWith({ 'config/git/ignore': '*.yaml\n' });
  const root = await repositoryWith('');
  const env = { ...gitEnvironment(home), GIT_DIR: join(home, 'elsewhere') };
  expect(await inspectGitSettings(root, env)).toEqual({
    ...EFFECTIVE,
    artifactsIncluded: 'overridden',
  });
});

test('what Git cannot answer is unverified', async () => {
  const outside = await workspaceWith(SETTINGS);
  expect(await inspectGitSettings(outside, gitEnvironment())).toEqual(UNVERIFIED);
  const withoutGit = { PATH: await emptyWorkspace() };
  expect(await inspectGitSettings(await repositoryWith(''), withoutGit)).toEqual(UNVERIFIED);
});

test('a repository whose index is broken is unverified, although the patterns can be read', async () => {
  const root = await repositoryWith('');
  await writeFile(join(root, '.git/index'), 'broken');
  expect(await inspectGitSettings(root, gitEnvironment())).toMatchObject({
    localFilesIgnored: 'unverified',
    artifactsIncluded: 'unverified',
  });
});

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
async function linesFor(root: string): Promise<readonly string[]> {
  return (await applicableByteSettings(root, gitEnvironment())).flatMap(({ lines }) => lines);
}

test.each(['', '* text=auto', '* text=auto eol=lf', '* -text', '*.txt text', '*.yaml diff=yaml'])(
  'line ending conversion is turned off for every artifact when the user left it to Git: %j',
  async (attributes) => {
    const root = await workspaceWith({ '.gitattributes': `${attributes}\n` });
    git(root, 'init', '-q');
    expect(await linesFor(root)).toEqual(EVERY_LINE);
  },
);

test.each([
  '*.md text',
  '*.md eol=lf',
  '*.md text=auto\nqa/**/*.md text eol=crlf',
  '*.md text=input',
])('line endings that the user chose are left alone: %j', async (attributes) => {
  const root = await workspaceWith({ '.gitattributes': `${attributes}\n` });
  git(root, 'init', '-q');
  const chosen = [
    '/exploratory/** -text',
    '/generated/briefs/** -text',
    '/generated/specs/** -text',
  ];
  expect(await linesFor(root)).toEqual(EVERY_LINE.filter((line) => !chosen.includes(line)));
});

test('without a repository, line ending conversion is turned off for every artifact', async () => {
  expect(await linesFor(await emptyWorkspace())).toEqual(EVERY_LINE);
});
