import { execFileSync } from 'node:child_process';
import { chmod, copyFile, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { expect, test } from 'vitest';
import {
  applicableByteSettings,
  environmentForGit,
  findRecordedVariants,
  inspectGitSettings,
  type GitSettings,
} from '../src/git-settings.ts';
import { ARTIFACT_DIRECTORIES } from '../src/layout.ts';
import { git, gitEnvironment, repositoryWith } from './git.ts';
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
/** 成果物の標準の名前。設計文書の「利用側リポジトリ内の境界」の表から読む。利用者は、この名前に合わせて指定を書く。 */
async function readStandardNames(): Promise<readonly string[]> {
  const url = new URL('../../../docs/architecture/overview.md', import.meta.url);
  const cells = (await readFile(url, 'utf8')).split('\n').map((line) => line.split('|')[1] ?? '');
  const patternsIn = (start: string) =>
    [...(cells.find((cell) => cell.startsWith(start)) ?? '').matchAll(/`([^`]*\*[^`]*)`/g)].map(
      ([, pattern]) => pattern!,
    );
  return [
    ...patternsIn(' `qa/project.yaml`'),
    ...patternsIn(' `qa/generated/`').map((pattern) => `qa/generated/${pattern}`),
  ];
}
const ARTIFACTS = await readStandardNames();

test('the standard names cover every directory of the artifacts', () => {
  const directories = ARTIFACTS.map((pattern) => pattern.slice(0, pattern.lastIndexOf('/')));
  expect(directories).toEqual(ARTIFACT_DIRECTORIES);
});

/** 効いている設定の後ろに、利用者の行を足したリポジトリ。 */
function effectiveRepositoryWith(ignore: string, attributes = ''): Promise<string> {
  return repositoryWith({
    '.gitignore': `${SETTINGS['.gitignore']}${ignore}\n`,
    '.gitattributes': `${SETTINGS['.gitattributes']}${attributes}\n`,
  });
}

test('settings that nothing overrides are effective', async () => {
  expect(await inspectGitSettings(await effectiveRepositoryWith(''), gitEnvironment())).toEqual(
    EFFECTIVE,
  );
});

test.each([
  '!*.sqlite',
  '!*.sqlite-wal',
  '!*.sqlite-shm',
  '!/.veridia-tmp-*',
  '!/qa/.veridia-tmp-*',
  ...ARTIFACTS.map((pattern) => `!/${pattern.slice(0, pattern.lastIndexOf('/'))}/.veridia-tmp-*`),
])('a local file that a user pattern brings back is reported: %s', async (pattern) => {
  expect(
    await inspectGitSettings(await effectiveRepositoryWith(pattern), gitEnvironment()),
  ).toEqual({
    ...EFFECTIVE,
    localFilesIgnored: 'overridden',
  });
});

test('files that Git tracks elsewhere do not matter', async () => {
  const root = await effectiveRepositoryWith('');
  await put(root, { 'README.md': '', 'qa/features/a.yaml': '', 'packages/.veridia/a': '' });
  git(root, 'add', '.');
  expect(await inspectGitSettings(root, gitEnvironment())).toEqual(EFFECTIVE);
});

test('a cache that Git already tracks is reported, although it is ignored', async () => {
  const root = await effectiveRepositoryWith('');
  await put(root, { '.veridia/old-cache': '' });
  git(root, 'add', '--force', '.veridia');
  expect(await inspectGitSettings(root, gitEnvironment())).toEqual({
    ...EFFECTIVE,
    localFilesIgnored: 'overridden',
  });
});

test.each([
  '/.gitignore',
  '/.gitattributes',
  '/qa/.gitattributes',
  '/qa/project.yaml',
  ...ARTIFACTS,
])(
  'an artifact or a settings file that a user pattern ignores is reported: %s',
  async (pattern) => {
    expect(
      await inspectGitSettings(await effectiveRepositoryWith(pattern), gitEnvironment()),
    ).toEqual({
      ...EFFECTIVE,
      artifactsIncluded: 'overridden',
    });
  },
);

test.each(ARTIFACTS.filter((pattern) => pattern.startsWith('qa/generated/')))(
  'a generated file that a user pattern expands is reported: %s',
  async (pattern) => {
    const root = await effectiveRepositoryWith('', `${pattern} linguist-generated=false`);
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
  const root = await effectiveRepositoryWith('', attributes);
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
  const root = await effectiveRepositoryWith('', attributes);
  expect(await inspectGitSettings(root, gitEnvironment())).toEqual(EFFECTIVE);
});

test('the settings of the person who runs it count, wherever they are', async () => {
  const home = await workspaceWith({
    'config/git/ignore': '*.yaml\n',
    'elsewhere/ignore': '*.md\n',
  });
  const settings = `[core]\nexcludesFile = "${join(home, 'elsewhere/ignore').replaceAll('\\', '/')}"\n`;
  await put(home, { 'elsewhere/config': settings });
  const environments = [
    gitEnvironment(home),
    { ...gitEnvironment(), GIT_CONFIG_GLOBAL: join(home, 'elsewhere/config') },
  ];
  for (const env of environments) {
    expect(await inspectGitSettings(await effectiveRepositoryWith(''), env)).toEqual({
      ...EFFECTIVE,
      artifactsIncluded: 'overridden',
    });
  }
});

test.each(['ident', 'filter=lfs', 'working-tree-encoding=UTF-16LE'])(
  'an attribute that only the person who runs it set, and that changes the bytes, is reported: %s',
  async (attribute) => {
    const home = await workspaceWith({ 'config/git/attributes': `*.md ${attribute}\n` });
    expect(
      await inspectGitSettings(await effectiveRepositoryWith(''), gitEnvironment(home)),
    ).toEqual({ ...EFFECTIVE, bytesPreserved: 'overridden' });
  },
);

test.each([
  ['GIT_DIR', '.'],
  ['GIT_COMMON_DIR', '.'],
  ['GIT_WORK_TREE', '.'],
  ['GIT_INDEX_FILE', 'broken'],
  ['GIT_OBJECT_DIRECTORY', 'absent'],
])(
  'another repository that a hook left in the environment is not asked: %s',
  async (name, path) => {
    const other = await workspaceWith({ broken: 'broken' });
    const env = { ...gitEnvironment(), [name]: join(other, path) };
    expect(await inspectGitSettings(await effectiveRepositoryWith(''), env)).toEqual(EFFECTIVE);
  },
);

test.each([
  ['GIT_LITERAL_PATHSPECS', '1'],
  ['GIT_ATTR_SOURCE', 'HEAD'],
])('how the caller of a hook runs Git does not matter: %s', async (name, value) => {
  const root = await effectiveRepositoryWith('');
  git(root, 'commit', '-qm', 'empty', '--allow-empty');
  const env = { ...gitEnvironment(), [name]: value };
  expect(await inspectGitSettings(root, env)).toEqual(EFFECTIVE);
});

test('Git gets the settings of the user, and nothing that the caller of a hook left', () => {
  const settings = {
    PATH: '/bin',
    HOME: '/home/user',
    GIT_CONFIG_GLOBAL: '/etc/other',
    GIT_CONFIG_SYSTEM: '/etc/other',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'safe.directory',
    GIT_CONFIG_VALUE_0: '*',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: '/home',
    GIT_DISCOVERY_ACROSS_FILESYSTEM: '1',
  };
  const remains = {
    // git rev-parse --local-env-vars が答える、リポジトリごとの変数。
    GIT_ALTERNATE_OBJECT_DIRECTORIES: '/other',
    GIT_CONFIG: '/other',
    GIT_CONFIG_PARAMETERS: "'attr.tree'='HEAD'",
    GIT_OBJECT_DIRECTORY: '/other',
    GIT_DIR: '/other',
    GIT_WORK_TREE: '/other',
    GIT_INDEX_FILE: '/other',
    GIT_PREFIX: 'other/',
    GIT_COMMON_DIR: '/other',
    // 呼び出し元の Git の動き方。
    GIT_LITERAL_PATHSPECS: '1',
    GIT_ICASE_PATHSPECS: '1',
    GIT_ATTR_SOURCE: 'HEAD',
  };
  expect(environmentForGit({ ...remains, ...settings })).toEqual(settings);
});

/** 起動はできるが、何を聞いても 1 を返す git を置く。 */
async function putBrokenGit(directory: string): Promise<void> {
  if (process.platform === 'win32') {
    const { SystemRoot } = gitEnvironment();
    await copyFile(join(SystemRoot!, 'System32/whoami.exe'), join(directory, 'git.exe'));
  } else {
    await writeFile(join(directory, 'git'), '#!/bin/sh\nexit 1\n');
    await chmod(join(directory, 'git'), 0o755);
  }
}

test('a program in the workspace is never run in the place of Git', async () => {
  const root = await effectiveRepositoryWith('');
  await putBrokenGit(root);
  const { PATH, ...env } = gitEnvironment();
  const withRelative = ['.', '', PATH].join(delimiter);
  // PWD は、シェルが作業ディレクトリを入れる変数。
  const variables = { PWD: root, ...env, PATH: withRelative };
  expect(await inspectGitSettings(root, variables)).toEqual(EFFECTIVE);
});

test('the first Git is the one that is asked, and is not taken for an answer when it does not work', async () => {
  const directory = await emptyWorkspace();
  await putBrokenGit(directory);
  const { PATH, ...others } = gitEnvironment();
  const env = { ...others, PATH: [directory, PATH].join(delimiter) };
  expect(await inspectGitSettings(await effectiveRepositoryWith(''), env)).toEqual(UNVERIFIED);
});

test.skipIf(process.platform === 'win32')(
  'a wrapper of Git that waits for an answer from the user gets none, and goes on',
  async () => {
    const directory = await emptyWorkspace();
    // 入力が終わっていれば 1 を返す。開いたままなら、1秒待って 128 より大きい値を返す。
    const wrapper = '#!/usr/bin/env bash\nread -t 1 -r; [ $? -eq 1 ] || exit 128\n';
    await writeFile(join(directory, 'git'), `${wrapper}PATH="\${PATH#*:}" exec git "$@"\n`);
    await chmod(join(directory, 'git'), 0o755);
    const { PATH, ...env } = gitEnvironment();
    const root = await effectiveRepositoryWith('');
    expect(
      await inspectGitSettings(root, { ...env, PATH: [directory, PATH].join(delimiter) }),
    ).toEqual(EFFECTIVE);
  },
);

test('Git is found behind entries that do not have it, and by the name that Windows gives the variable', async () => {
  const { PATH, ...env } = gitEnvironment();
  const other = await workspaceWith({ file: 'not a directory', 'git/inner': 'not a program' });
  const Path = [other, join(other, 'file'), join(other, 'absent'), PATH].join(delimiter);
  const root = await effectiveRepositoryWith('');
  expect(await inspectGitSettings(root, { ...env, Path })).toEqual(EFFECTIVE);
});

test('what Git cannot answer is unverified', async () => {
  const outside = await workspaceWith(SETTINGS);
  expect(await inspectGitSettings(outside, gitEnvironment())).toEqual(UNVERIFIED);
  for (const withoutGit of [{ PATH: await emptyWorkspace() }, { PATH: undefined }, {}]) {
    const root = await effectiveRepositoryWith('');
    expect(await inspectGitSettings(root, withoutGit)).toEqual(UNVERIFIED);
  }
});

test('a repository whose index is broken is unverified, although the patterns can be read', async () => {
  const root = await effectiveRepositoryWith('');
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
async function linesFor(root: string): Promise<readonly string[] | undefined> {
  return (await applicableByteSettings(root, gitEnvironment()))?.flatMap(({ lines }) => lines);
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
  const settings = await applicableByteSettings(await repositoryWith({}), gitEnvironment(home));
  expect(settings?.flatMap(({ lines }) => lines)).toEqual(EVERY_LINE);
});

test('without a repository, there is no answer about the line endings', async () => {
  expect(await linesFor(await emptyWorkspace())).toBeUndefined();
});

test('when the user chose every line ending, there is nothing to turn off', async () => {
  expect(await linesFor(await repositoryWith({ '.gitattributes': '* text\n' }))).toEqual([]);
});

test('a long answer of Git is read to the end', async () => {
  const root = await repositoryWith({});
  git(root, 'config', 'core.ignorecase', 'true');
  const paths = Array.from({ length: 6000 }, (_, index) => `qa/${index}${'x'.repeat(200)}`);
  const entries = [...paths, 'qa/Features/last.yaml'].map(
    (path) => `100644 ${'1'.repeat(40)}\t${path}\n`,
  );
  execFileSync('git', ['update-index', '--index-info'], { cwd: root, input: entries.join('') });
  expect(await findRecordedVariants(root, gitEnvironment())).toEqual([
    { standard: 'qa/features', recorded: 'qa/Features' },
  ]);
});
