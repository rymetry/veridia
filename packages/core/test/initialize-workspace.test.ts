import { spawnSync } from 'node:child_process';
import { chmod, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test, vi } from 'vitest';
import { nodeFileOps } from '../src/file-ops.ts';
import { initializeWorkspace, managedPath, openArtifactReader } from '../src/index.ts';
import { git, gitEnvironment, openAs, repositoryWith, respell } from './git.ts';
import { emptyWorkspace, everything, put, workspaceWith, type Files } from './workspace.ts';

const PROJECT = 'schemaVersion: 1\n';
const IGNORE = '/.veridia/**\n!/.veridia/**/\n/.veridia-tmp-*\n/qa/**/.veridia-tmp-*\n';
const ATTRIBUTES = '/qa/generated/** linguist-generated=true\n';
const ARTIFACT_ATTRIBUTES = [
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
  '',
].join('\n');
const INITIALIZED = {
  '.gitattributes': ATTRIBUTES,
  '.gitignore': IGNORE,
  qa: null,
  'qa/.gitattributes': ARTIFACT_ATTRIBUTES,
  'qa/decisions': null,
  'qa/defects': null,
  'qa/exploratory': null,
  'qa/features': null,
  'qa/generated': null,
  'qa/generated/briefs': null,
  'qa/generated/proofs': null,
  'qa/generated/specs': null,
  'qa/incompleteness': null,
  'qa/project.yaml': PROJECT,
  'qa/questions': null,
};
const FILES = ['.gitignore', '.gitattributes', 'qa/.gitattributes', 'qa/project.yaml'];
const start = (root: string) => initializeWorkspace(root, gitEnvironment(), Buffer.from(PROJECT));
const initialize = async (root: string) => (await start(root)).files;

afterEach(() => {
  vi.restoreAllMocks();
});

test('an empty workspace gets every directory and setting, and a second run changes nothing', async () => {
  const root = await repositoryWith({});
  expect(await initialize(root)).toEqual(FILES.map((path) => ({ path, status: 'created' })));
  expect(await everything(root)).toEqual(INITIALIZED);
  expect(await initialize(root)).toEqual(FILES.map((path) => ({ path, status: 'unchanged' })));
  expect(await everything(root)).toEqual(INITIALIZED);
});

test('empty files count as files that the user made', async () => {
  const root = await repositoryWith({ '.gitignore': '', 'qa/project.yaml': '' });
  expect(await initialize(root)).toEqual([
    { path: '.gitignore', status: 'updated' },
    { path: '.gitattributes', status: 'created' },
    { path: 'qa/.gitattributes', status: 'created' },
    { path: 'qa/project.yaml', status: 'unchanged' },
  ]);
  expect(await everything(root)).toEqual({ ...INITIALIZED, 'qa/project.yaml': '' });
});

test('what the user wrote is kept, and only missing lines are added', async () => {
  const mine = {
    '.gitignore': 'dist/\n!/.veridia/keep\n',
    '.gitattributes': '*.png binary',
    'qa/project.yaml': 'schemaVersion: 1\nname: mine\n',
    'qa/features/coupon.yaml': 'id: coupon\n',
    'README.md': 'mine\n',
  };
  const root = await repositoryWith(mine);
  const result = await initialize(root);
  expect(result).toEqual([
    { path: '.gitignore', status: 'updated' },
    { path: '.gitattributes', status: 'updated' },
    { path: 'qa/.gitattributes', status: 'created' },
    { path: 'qa/project.yaml', status: 'unchanged' },
  ]);
  expect(await everything(root)).toEqual({
    ...INITIALIZED,
    ...mine,
    '.gitignore': `${IGNORE}${mine['.gitignore']}`,
    '.gitattributes': `${ATTRIBUTES}${mine['.gitattributes']}`,
  });
});

test.each([
  '/.veridia/**',
  '/.veridia/',
  '.veridia/',
  '/.veridia',
  '.veridia',
  '/.veridia/*',
  '.veridia/*',
  '.veridia/**',
])('a cache that is already ignored is not ignored again: %s', async (line) => {
  const root = await workspaceWith({ '.gitignore': `${line}\n` });
  await initialize(root);
  expect(await readFile(join(root, '.gitignore'), 'utf8')).toBe(
    `/.veridia-tmp-*\n/qa/**/.veridia-tmp-*\n${line}\n`,
  );
});

test.each([
  '/qa/generated/** linguist-generated=true',
  '/qa/generated/** linguist-generated',
  'qa/generated/** linguist-generated=true',
  'qa/generated/** linguist-generated',
])('generated files that are already collapsed are not collapsed again: %s', async (line) => {
  const root = await workspaceWith({ '.gitattributes': `${line}\n` });
  await initialize(root);
  expect(await readFile(join(root, '.gitattributes'), 'utf8')).toBe(`${line}\n`);
});

test('when the user chose every line ending, no file is made for it, and none is reported', async () => {
  const root = await repositoryWith({ '.gitattributes': '* text eol=lf\n' });
  const result = await initialize(root);
  expect(result.map(({ path }) => path)).toEqual([
    '.gitignore',
    '.gitattributes',
    'qa/project.yaml',
  ]);
  expect(await everything(join(root, 'qa'))).not.toHaveProperty('.gitattributes');
});

test('a workspace below the top of the repository gets settings that work there', async () => {
  const top = { '.gitattributes': '*.md text eol=lf\n' };
  const repository = await repositoryWith({ ...top, 'apps/shop/README.md': '' });
  const root = join(repository, 'apps/shop');
  expect(await start(root)).toEqual({
    files: FILES.map((path) => ({ path, status: 'created' })),
    git: {
      localFilesIgnored: 'effective',
      artifactsIncluded: 'effective',
      generatedCollapsed: 'effective',
      // 上のディレクトリで利用者が選んだ改行の設定は、そのまま残す。
      bytesPreserved: 'overridden',
    },
  });
  const paths = ['qa/exploratory/a.md', 'qa/features/a.yaml'];
  expect(git(root, 'check-attr', 'text', '--', ...paths)).toBe(
    `${paths[0]}: text: set\n${paths[1]}: text: unset\n`,
  );
  expect((await readdir(repository)).sort()).toEqual(['.git', '.gitattributes', 'apps']);
});

test('line endings that the user chose are kept, also when Git could not be asked at first', async () => {
  const root = await workspaceWith({ '.gitattributes': '*.md text eol=lf\n' });
  const report = [
    { path: '.gitignore', status: 'created' },
    { path: '.gitattributes', status: 'updated' },
    { path: 'qa/project.yaml', status: 'created' },
  ];
  expect(await initialize(root)).toEqual(report);
  git(root, 'init', '-q');
  expect(await initialize(root)).toEqual([
    { path: '.gitignore', status: 'unchanged' },
    { path: '.gitattributes', status: 'unchanged' },
    { path: 'qa/.gitattributes', status: 'created' },
    { path: 'qa/project.yaml', status: 'unchanged' },
  ]);
  const paths = ['qa/exploratory/a.md', 'qa/features/a.yaml'];
  expect(git(root, 'check-attr', 'text', '--', ...paths)).toBe(
    `${paths[0]}: text: set\n${paths[1]}: text: unset\n`,
  );
});

test.each(['.gitignore', '.gitattributes', 'qa/.gitattributes'])(
  'a settings file that is not UTF-8 text is left alone, and nothing is written: %s',
  async (path) => {
    const root = await workspaceWith({ [path]: Buffer.from('dist\n', 'utf16le') });
    const before = await everything(root);
    await expect(initialize(root)).rejects.toMatchObject({
      code: 'WORKSPACE_CONFLICT',
      message: `${path} が UTF-8 のテキストではないので、設定を足せません。`,
      details: { path },
    });
    expect(await everything(root)).toEqual(before);
  },
);

test.each([
  ['a settings file', '.gitattributes'],
  ['the project file', 'qa/project.yaml'],
  ['a parent directory', 'qa'],
  ['a directory that is made last', 'qa/generated/specs'],
])('a link in the place of %s stops the run before the first write', async (_, path) => {
  const outside = await emptyWorkspace();
  const root = await emptyWorkspace();
  await put(root, { [join(path, '../placeholder')]: '' });
  await symlink(outside, join(root, path), 'junction');
  await expect(initialize(root)).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT',
    details: { path },
  });
  expect(await everything(outside)).toEqual({});
  await expect(readFile(join(root, '.gitignore'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test.each([
  ['QA/README.md', 'QA', 'qa'],
  ['QA/features/a.yaml', 'QA', 'qa'],
  ['qa/Generated/Proofs/a.proof.json', 'qa/Generated', 'qa/generated'],
  ['qa/Project.yaml', 'qa/Project.yaml', 'qa/project.yaml'],
  ['.GITIGNORE', '.GITIGNORE', '.gitignore'],
])(
  'what differs from a standard name only in case is never changed: %s',
  async (path, actual, name) => {
    const root = await repositoryWith({ [path]: 'theirs\n' });
    const before = await everything(root);
    if ((await nodeFileOps.kind(join(root, name))) === 'absent') {
      // 大文字と小文字を区別する場所では、別のものなので、並べて作る。
      expect((await initialize(root)).map(({ status }) => status)).toEqual(
        FILES.map(() => 'created'),
      );
      expect(await everything(root)).toEqual({ ...INITIALIZED, ...before });
    } else {
      await expect(initialize(root)).rejects.toMatchObject({
        code: 'WORKSPACE_CONFLICT',
        details: { path: actual },
      });
      expect(await everything(root)).toEqual(before);
    }
  },
);

/** Git に recorded の名前で記録した後で、ディスク上の名前だけを standard に変えたリポジトリ。 */
async function renamedOutsideGit(recorded: string, standard: string, ignoreCase: string) {
  const root = await repositoryWith({ [recorded]: 'theirs\n' });
  git(root, 'config', 'core.ignorecase', ignoreCase);
  git(root, 'add', recorded);
  await rm(join(root, recorded.split('/')[0]!), { recursive: true });
  await put(root, { [standard]: 'theirs\n' });
  return root;
}

test.each([
  ['QA/README.md', 'qa/README.md', 'QA', 'qa'],
  // ディレクトリを変えれば、中のファイルも一緒に変わる。
  ['QA/project.yaml', 'qa/project.yaml', 'QA', 'qa'],
  ['QA/Generated/x', 'qa/generated/x', 'QA', 'qa'],
  ['qa/Generated/Proofs/x', 'qa/generated/proofs/x', 'qa/Generated', 'qa/generated'],
  ['qa/generated/Proofs/x', 'qa/generated/proofs/x', 'qa/generated/Proofs', 'qa/generated/proofs'],
  ['qa/Project.yaml', 'qa/project.yaml', 'qa/Project.yaml', 'qa/project.yaml'],
  ['qa/.GitAttributes', 'qa/.gitattributes', 'qa/.GitAttributes', 'qa/.gitattributes'],
  ['.GITIGNORE', '.gitignore', '.GITIGNORE', '.gitignore'],
  ['.GitAttributes', '.gitattributes', '.GitAttributes', '.gitattributes'],
])(
  'a name that Git keeps recording in another case stops the run before the first write: %s',
  async (path, renamed, recorded, standard) => {
    const root = await renamedOutsideGit(path, renamed, 'yes');
    const before = await everything(root);
    await expect(start(root)).rejects.toMatchObject({
      code: 'WORKSPACE_CONFLICT',
      message: `Git が ${standard} を ${recorded} という名前で記録しています。リポジトリの最上位で、git mv で ${recorded} を別の名前に変え、もう一度 git mv で ${standard} に変えてください。手元にないときは、先に git --literal-pathspecs restore か git sparse-checkout add で戻してください。`,
      details: { path: recorded },
    });
    expect(await everything(root)).toEqual(before);
  },
);

test('the way out that is told makes Git record the standard names', async () => {
  const root = await repositoryWith({ 'QA/README.md': 'theirs\n' });
  git(root, 'config', 'core.ignorecase', 'true');
  git(root, 'add', 'QA/README.md');
  await expect(start(root)).rejects.toMatchObject({ details: { path: 'QA' } });
  git(root, 'mv', 'QA', 'qa-old');
  git(root, 'mv', 'qa-old', 'qa');
  await initialize(root);
  git(root, 'add', '-A');
  expect(git(root, 'ls-files').split('\n')).toEqual([
    '.gitattributes',
    '.gitignore',
    'qa/.gitattributes',
    'qa/README.md',
    'qa/project.yaml',
    '',
  ]);
});

test.each([
  ['a Git that tells the cases apart', 'QA/README.md', 'qa/README.md', 'no'],
  [
    'a Git that tells the cases apart below a standard name',
    'qa/Generated/x',
    'qa/generated/x',
    'no',
  ],
  ['a name that only begins like a standard one', 'qa/Generated2/x', 'qa/Generated2/x', 'yes'],
  ['a file of the user', 'qa/README.md', 'qa/README.md', 'yes'],
])('%s does not stop the run', async (_, recorded, renamed, ignoreCase) => {
  const root = await renamedOutsideGit(recorded, renamed, ignoreCase);
  expect((await initialize(root)).map(({ status }) => status)).toEqual(FILES.map(() => 'created'));
});

test('a name in another case below a directory in another case is told from the top of the repository', async () => {
  const root = await renamedOutsideGit('App/QA/x', 'app/qa/x', 'yes');
  await openAs(root, 'App', 'app');
  const before = await everything(root);
  await expect(start(join(root, 'app'))).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT',
    message: `Git が App/qa を App/QA という名前で記録しています。リポジトリの最上位で、git mv で App/QA を別の名前に変え、もう一度 git mv で App/qa に変えてください。手元にないときは、先に git --literal-pathspecs restore か git sparse-checkout add で戻してください。`,
    details: { path: 'QA' },
  });
  expect(await everything(root)).toEqual(before);
});

test('only the directories above in another case do not stop the run, because everything stays together', async () => {
  const root = await renamedOutsideGit('App/qa/x', 'app/qa/x', 'yes');
  await openAs(root, 'App', 'app');
  expect(await initialize(join(root, 'app'))).toHaveLength(FILES.length);
});

test.skipIf(process.platform === 'win32')(
  'a line break in a name does not make two names of it',
  async () => {
    const root = await repositoryWith({ 'qa/notes\nQA': '' });
    git(root, 'config', 'core.ignorecase', 'true');
    git(root, 'add', '.');
    expect(await initialize(root)).toHaveLength(FILES.length);
  },
);

// Git に記録されていて、手元にないもの

const OWN: Files = {
  '.gitignore': 'mine/\n',
  '.gitattributes': '*.png binary\n',
  'qa/.gitattributes': '/private/** -diff\n',
  'qa/project.yaml': 'schemaVersion: 1\nname: mine\n',
};
async function committed(files: Files): Promise<string> {
  const root = await repositoryWith(files);
  git(root, 'add', '--force', '.');
  git(root, 'commit', '-qm', 'files');
  return root;
}
const DELETED =
  '手元にありません。リポジトリの最上位で、git --literal-pathspecs restore で戻すか、要らなければ git --literal-pathspecs rm で記録を消してから、もう一度実行してください。';
const LEFT_OUT =
  '手元に展開しない指定になっています。リポジトリの最上位で、git sparse-checkout add で展開するか、git update-index --no-skip-worktree で指定を外してから git --literal-pathspecs restore で戻し、もう一度実行してください。';
async function expectMissing(
  root: string,
  path: string,
  reason: string,
  [workspace, recorded] = ['', ''],
): Promise<void> {
  const before = await everything(root);
  await expect(start(join(root, workspace))).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT',
    message: `${recorded}${path} は Git に記録されていますが、${reason}`,
    details: { path },
  });
  expect(await everything(root)).toEqual(before);
}

test.each(FILES)('a recorded file that was deleted is not made again: %s', async (path) => {
  const root = await committed(OWN);
  await rm(join(root, path));
  await expectMissing(root, path, DELETED);
  git(root, 'rm', '-q', '--cached', path);
  expect((await initialize(root)).find((file) => file.path === path)?.status).toBe('created');
});

test.each([
  ['App', 'app', 'true'],
  ['App', 'app', 'false'],
  // macOS のファイルシステムは同じ名前とみなすが、小文字にそろえて比べても一致しない。
  ['straße', 'strasse', 'true'],
  // 濁点を分けた書き方。macOS の Git は、設定によって、この書き方のまま記録する。
  ['デザイン'.normalize('NFD'), 'デザイン'.normalize('NFC'), 'true'],
])(
  'a missing file is told by the name that Git records from the top of the repository: %s, %s, core.ignorecase=%s',
  async (recorded, actual, ignoreCase) => {
    const files = { [`${recorded}/README.md`]: '', [`${recorded}/qa/project.yaml`]: 'theirs' };
    const root = await repositoryWith(files);
    git(root, 'config', 'core.precomposeunicode', 'false');
    git(root, 'add', '.');
    git(root, 'config', 'core.precomposeunicode', 'true');
    git(root, 'config', 'core.ignorecase', ignoreCase);
    await rm(join(root, recorded, 'qa'), { recursive: true });
    await respell(root, recorded, actual);
    await expectMissing(root, 'qa/project.yaml', DELETED, [actual, `${recorded}/`]);
  },
);

test.each([
  ['qa', 'qa'],
  ['qa/generated', 'qa/generated'],
  ['qa/features', 'qa/features'],
  ['.gitattributes/items', '.gitattributes'],
  ['qa/project.yaml/items', 'qa/project.yaml'],
])(
  'something else that Git records in the place of a standard name is kept: %s',
  async (path, name) => {
    const root = await committed({ 'README.md': '', [path]: 'theirs' });
    await rm(join(root, name), { recursive: true });
    await expectMissing(root, path, DELETED);
  },
);

test('what a sparse checkout leaves out is not made again, and is kept once it is there', async () => {
  const root = await committed({ ...OWN, 'src/a': '' });
  git(root, 'sparse-checkout', 'set', '--cone', 'src');
  await expectMissing(root, 'qa/.gitattributes', LEFT_OUT);
  git(root, 'sparse-checkout', 'add', 'qa');
  await initialize(root);
  const after = await everything(root);
  expect(after['qa/project.yaml']).toBe(OWN['qa/project.yaml']);
  expect(after['qa/.gitattributes']).toBe(`${ARTIFACT_ATTRIBUTES}${OWN['qa/.gitattributes']}`);
});

test.each([
  ['--assume-unchanged', DELETED],
  ['--skip-worktree', LEFT_OUT],
])('a file that is hidden from Git by hand can be brought back: %s', async (flag, reason) => {
  const root = await committed(OWN);
  git(root, 'update-index', flag, 'qa/project.yaml');
  git(root, 'update-index', '--assume-unchanged', 'qa/project.yaml');
  await rm(join(root, 'qa/project.yaml'));
  await expectMissing(root, 'qa/project.yaml', reason);
  if (reason === LEFT_OUT) git(root, 'update-index', '--no-skip-worktree', 'qa/project.yaml');
  git(root, 'restore', 'qa/project.yaml');
  await initialize(root);
  expect((await everything(root))['qa/project.yaml']).toBe(OWN['qa/project.yaml']);
});

const refusal = (repository: string) => ({
  code: 'WORKSPACE_CONFLICT',
  message: `${join(repository, '.git')} がありますが、Git に問い合わせられません。git status が動くようにしてから、もう一度実行してください。`,
});
const withoutGit = async () => ({ PATH: await emptyWorkspace() });

test.each([
  ['whose settings are broken', { '.git/config': '[' }],
  ['that is broken so much that Git does not see it', { '.git/HEAD': '' }],
  ['that belongs to another one that is gone', { '.git': 'gitdir: /absent/.git/worktrees/one' }],
])('nothing is written in a repository %s', async (_, files) => {
  const root = await workspaceWith({ 'child/README.md': '' });
  if (!('.git' in files)) git(root, 'init', '-q');
  await put(root, files);
  await expect(start(join(root, 'child'))).rejects.toMatchObject(refusal(root));
  expect(await everything(join(root, 'child'))).toEqual({ 'README.md': '' });
});

test('without Git, nothing is written where a repository may record it', async () => {
  const root = await committed(OWN);
  await rm(join(root, '.gitignore'));
  await rm(join(root, 'qa/project.yaml'));
  const before = await everything(root);
  const run = initializeWorkspace(root, await withoutGit(), Buffer.from(PROJECT));
  await expect(run).rejects.toMatchObject(refusal(root));
  expect(await everything(root)).toEqual(before);
});

test('without Git, nothing is written in another working tree of a repository', async () => {
  const root = join(await emptyWorkspace(), 'linked');
  git(await committed(OWN), 'worktree', 'add', '-q', root);
  await rm(join(root, 'qa/project.yaml'));
  const run = initializeWorkspace(root, await withoutGit(), Buffer.from(PROJECT));
  await expect(run).rejects.toMatchObject(refusal(root));
});

test('the advice does not reach other directories when a name looks like a pattern', async () => {
  const path = 'qa/project.yaml';
  const root = await committed({ [`[ab]/${path}`]: 'recorded', [`a/${path}`]: 'recorded' });
  await rm(join(root, '[ab]', path));
  await writeFile(join(root, 'a', path), 'edited');
  await expectMissing(root, path, DELETED, ['[ab]', '[ab]/']);
  git(root, '--literal-pathspecs', 'restore', '--', `[ab]/${path}`);
  expect(await readFile(join(root, '[ab]', path), 'utf8')).toBe('recorded');
  expect(await readFile(join(root, 'a', path), 'utf8')).toBe('edited');
});

test('artifacts that are not there do not stop the run', async () => {
  const root = await committed({ ...OWN, 'qa/features/a.yaml': '', 'qa/project.yaml.bak': '' });
  await rm(join(root, 'qa/features'), { recursive: true });
  await rm(join(root, 'qa/project.yaml.bak'));
  expect(await initialize(root)).toHaveLength(FILES.length);
});

test.each([
  ['.gitignore', ['--skip-worktree']],
  ['.gitattributes', ['--assume-unchanged']],
  ['qa/.gitattributes', ['--skip-worktree', '--assume-unchanged']],
])('a change that Git would not see is not made: %s, %j', async (path, flags) => {
  const root = await committed(OWN);
  for (const flag of flags) git(root, 'update-index', flag, path);
  const before = await everything(root);
  await expect(start(root)).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT',
    message: `${path} の変更は、Git から見えない指定になっています。リポジトリの最上位で、git update-index の --no-skip-worktree か --no-assume-unchanged で指定を外してから、もう一度実行してください。`,
    details: { path },
  });
  expect(await everything(root)).toEqual(before);
});

test('a change that Git would not see is told by the name that Git records from the top of the repository', async () => {
  const root = await committed({ 'App/.gitignore': 'mine/\n' });
  git(root, 'config', 'core.ignorecase', 'true');
  git(root, 'update-index', '--skip-worktree', 'App/.gitignore');
  await respell(root, 'App', 'app');
  await expect(start(join(root, 'app'))).rejects.toMatchObject({
    message: expect.stringMatching(/^App\/\.gitignore の変更は、/),
    details: { path: '.gitignore' },
  });
});

test('files whose changes Git does not see do not stop a run that leaves them as they are', async () => {
  const root = await committed(OWN);
  git(root, 'update-index', '--skip-worktree', 'qa/project.yaml');
  await initialize(root);
  git(root, 'add', '.');
  for (const path of FILES) git(root, 'update-index', '--assume-unchanged', path);
  expect(await initialize(root)).toEqual(FILES.map((path) => ({ path, status: 'unchanged' })));
});

// 上のディレクトリの指定

test('what a directory above expands in a pull request stays so, and is reported', async () => {
  const root = await repositoryWith({
    '.gitattributes': '/child/qa/generated/briefs/** linguist-generated=false\n',
    'child/README.md': '',
  });
  const { files, git: states } = await start(join(root, 'child'));
  expect(files.map(({ path }) => path)).toEqual([
    '.gitignore',
    'qa/.gitattributes',
    'qa/project.yaml',
  ]);
  expect(states).toEqual({
    localFilesIgnored: 'effective',
    artifactsIncluded: 'effective',
    generatedCollapsed: 'overridden',
    bytesPreserved: 'effective',
  });
  expect(git(root, 'check-attr', 'linguist-generated', 'child/qa/generated/briefs/a.md')).toBe(
    'child/qa/generated/briefs/a.md: linguist-generated: false\n',
  );
});

// 許すものだけを並べる .gitignore。中のものをすべて許しても、作り直せるファイルは載せない。
test('a directory above that keeps everything in Git does not keep the local files', async () => {
  const root = await repositoryWith({
    '.gitignore': '/*\n!/.gitignore\n!/packages/\n!/packages/**\n',
    'packages/shop/README.md': '',
  });
  const shop = join(root, 'packages/shop');
  const { git: states } = await start(shop);
  expect(states.localFilesIgnored).toBe('effective');
  await put(shop, {
    '.veridia/index.sqlite': '',
    '.veridia-tmp-x': '',
    'qa/features/.veridia-tmp-x': '',
    'qa/features/a.yaml': '',
  });
  git(root, 'add', '.');
  const added = git(shop, 'ls-files').split('\n').slice(0, -1);
  expect(added.sort()).toEqual(['README.md', 'qa/features/a.yaml', ...FILES].sort());
});

test('what only the person who runs it ignores does not change what everyone shares', async () => {
  const personal = '.veridia/\n.veridia-tmp-*\ngenerated/\n';
  const home = await workspaceWith({ 'config/git/ignore': personal });
  const root = await repositoryWith({
    '.git/info/exclude': personal,
    '.gitignore': '!/child/.veridia/**\n!/child/qa/generated/**\n',
    'child/README.md': '',
  });
  const child = join(root, 'child');
  await initializeWorkspace(child, gitEnvironment(home), Buffer.from(PROJECT));
  expect(await readFile(join(child, '.gitignore'), 'utf8')).toBe(IGNORE);
});

// 1段目と2段目の間

/** 1段目（.gitignore）の置き換えが終わった直後に action を行う。 */
function afterFirstStep(action: () => Promise<unknown>): void {
  const rename = nodeFileOps.rename;
  vi.spyOn(nodeFileOps, 'rename').mockImplementationOnce(async (from, to) => {
    await rename(from, to);
    await action();
  });
}

test.each(FILES)('a file that disappears halfway stops the run: %s', async (path) => {
  const root = await repositoryWith({});
  await initialize(root);
  await rm(join(root, '.gitignore'));
  afterFirstStep(() => rm(join(root, path)));
  await expect(initialize(root)).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT',
    message: `${path} が処理中に変更されました。`,
    details: { path, applied: ['.gitignore'] },
  });
  const { [path]: _, ...rest } = INITIALIZED as Record<string, string | null>;
  expect(await everything(root)).toEqual(rest);
});

test.each(['.gitignore', 'qa/project.yaml'])(
  'a file that disappears while another is tried again stops the run: %s',
  async (path) => {
    const root = await repositoryWith({ 'qa/project.yaml': PROJECT });
    const rename = nodeFileOps.rename;
    vi.spyOn(nodeFileOps, 'rename')
      .mockImplementationOnce(rename)
      .mockRejectedValueOnce(new Error('EBUSY'));
    vi.spyOn(nodeFileOps, 'wait').mockImplementationOnce(() => rm(join(root, path)));
    await expect(initialize(root)).rejects.toMatchObject({
      code: 'WORKSPACE_CONFLICT',
      message: `${path} が処理中に変更されました。`,
      details: { path, applied: ['.gitignore'], leftovers: [] },
    });
    expect(await everything(root)).not.toHaveProperty(['.gitattributes']);
  },
);

test('an edit made halfway is kept, and no directory is made', async () => {
  const root = await emptyWorkspace();
  afterFirstStep(() => writeFile(join(root, '.gitattributes'), 'mine'));
  await expect(initialize(root)).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT',
    details: { path: '.gitattributes', applied: ['.gitignore'] },
  });
  expect(await everything(root)).toEqual({ '.gitattributes': 'mine', '.gitignore': IGNORE });
});

test('a failure in the second step reports the files of both steps, and leaves no directories', async () => {
  const root = await repositoryWith({});
  const rename = nodeFileOps.rename;
  vi.spyOn(nodeFileOps, 'wait').mockResolvedValue();
  vi.spyOn(nodeFileOps, 'rename').mockImplementation(async (from, to) => {
    if (to === join(root, 'qa/.gitattributes')) throw new Error('EPERM');
    await rename(from, to);
  });
  const error = await initialize(root).catch((reason: unknown) => reason);
  expect(error).toMatchObject({
    code: 'WRITE_FAILED',
    message: '変更を書き込めませんでした（EPERM）。',
    details: { applied: ['.gitignore', '.gitattributes'], leftovers: [] },
    cause: { cause: { message: 'EPERM' } },
  });
  expect(await everything(root)).toEqual({ '.gitattributes': ATTRIBUTES, '.gitignore': IGNORE });
  vi.restoreAllMocks();
  await initialize(root);
  expect(await everything(root)).toEqual(INITIALIZED);
});

test('a failure in the second step does not claim files that the first step left as they were', async () => {
  const root = await repositoryWith({});
  await initialize(root);
  await rm(join(root, '.gitattributes'));
  vi.spyOn(nodeFileOps, 'wait').mockResolvedValue();
  vi.spyOn(nodeFileOps, 'rename').mockRejectedValue(new Error('EPERM'));
  await expect(initialize(root)).rejects.toMatchObject({
    code: 'WRITE_FAILED',
    details: { applied: [], leftovers: [] },
  });
});

test('what the second step could not remove is reported', async () => {
  const root = await repositoryWith({});
  vi.spyOn(nodeFileOps, 'wait').mockResolvedValue();
  afterFirstStep(async () => {
    vi.spyOn(nodeFileOps, 'rename').mockRejectedValue(new Error('EPERM'));
    vi.spyOn(nodeFileOps, 'remove').mockRejectedValue(new Error('EBUSY'));
  });
  const error = await initialize(root).catch((reason: unknown) => reason);
  const remaining = Object.keys(await everything(root)).filter((path) =>
    path.includes('.veridia-tmp-'),
  );
  expect(remaining).toHaveLength(3);
  expect(error).toMatchObject({
    code: 'WRITE_FAILED',
    details: {
      applied: ['.gitignore'],
      leftovers: expect.arrayContaining(remaining.map((path) => join(root, path))),
    },
  });
});

test('a read error at the start of the second step reports what the first step wrote', async () => {
  const root = await emptyWorkspace();
  const cause = new Error('EIO');
  afterFirstStep(async () => {
    vi.spyOn(nodeFileOps, 'read').mockRejectedValue(cause);
  });
  const error = await initialize(root).catch((reason: unknown) => reason);
  expect(error).toMatchObject({
    code: 'WRITE_FAILED',
    message: '変更を書き込めませんでした（EIO）。',
    details: { applied: ['.gitignore'], leftovers: [] },
  });
  expect(error).toHaveProperty('cause', cause);
});

test('a file that another run makes halfway is reported as it is', async () => {
  const root = await repositoryWith({});
  afterFirstStep(() => writeFile(join(root, '.gitattributes'), ATTRIBUTES));
  expect(await initialize(root)).toEqual([
    { path: '.gitignore', status: 'created' },
    { path: '.gitattributes', status: 'unchanged' },
    { path: 'qa/.gitattributes', status: 'created' },
    { path: 'qa/project.yaml', status: 'created' },
  ]);
  expect(await everything(root)).toEqual(INITIALIZED);
});

test('a temporary file that a killed process leaves does not show up, and the next run succeeds', async () => {
  const root = await emptyWorkspace();
  git(root, 'init', '-q');
  await initialize(root);
  await put(root, { 'qa/features/a.yaml': 'old a' });
  git(root, 'add', '-A');
  const script = fileURLToPath(new URL('./kill-before-rename.ts', import.meta.url));
  const child = spawnSync(process.execPath, ['--experimental-strip-types', script, root], {
    env: gitEnvironment(),
    encoding: 'utf8',
  });
  expect(child.stderr).not.toContain('Error');
  expect(child.status).not.toBe(0);
  const features = Object.keys(await everything(join(root, 'qa/features')));
  expect(features).toEqual([expect.stringMatching(/^\.veridia-tmp-/), 'a.yaml']);
  expect(await readFile(join(root, 'qa/features/a.yaml'), 'utf8')).toBe('old a');
  expect((await (await openArtifactReader(root)).list('qa/features')).files).toEqual([
    managedPath('qa/features/a.yaml'),
  ]);
  expect(git(root, 'status', '--porcelain')).not.toContain('.veridia-tmp-');
  expect((await initialize(root)).map(({ status }) => status)).toEqual(
    FILES.map(() => 'unchanged'),
  );
});

test('two runs at the same time both succeed, and both report every file', async () => {
  for (let round = 0; round < 20; round += 1) {
    const root = await repositoryWith({ '.gitignore': 'mine\n' });
    const reports = await Promise.all([initialize(root), initialize(root)]);
    expect(reports.map((files) => files.map(({ path }) => path))).toEqual([FILES, FILES]);
    expect(await everything(root)).toEqual({ ...INITIALIZED, '.gitignore': `${IGNORE}mine\n` });
  }
});

// Git での効き方

test.each(['', '* text=auto\n'])(
  'artifacts keep their bytes in a clone that converts line endings: %j',
  async (attributes) => {
    const root = await repositoryWith({ '.gitattributes': attributes });
    await initialize(root);
    const artifacts = {
      'qa/features/lf.yaml': 'a: 1\nb: 2\n',
      'qa/features/crlf.yaml': 'a: 1\r\nb: 2\r\n',
      'qa/generated/briefs/a.brief.md': '# a\n',
    };
    await put(root, artifacts);
    git(root, '-c', 'core.autocrlf=true', 'add', '-A');
    git(root, 'commit', '-qm', 'artifacts');
    const parent = await emptyWorkspace();
    git(parent, '-c', 'core.autocrlf=true', 'clone', '-q', root, 'copy');
    expect(await everything(join(parent, 'copy/qa'))).toMatchObject({
      'project.yaml': PROJECT,
      'features/lf.yaml': artifacts['qa/features/lf.yaml'],
      'features/crlf.yaml': artifacts['qa/features/crlf.yaml'],
      'generated/briefs/a.brief.md': artifacts['qa/generated/briefs/a.brief.md'],
    });
  },
);

test('a file of the user under qa keeps the line endings the user chose', async () => {
  const root = await repositoryWith({
    '.gitattributes': 'qa/docs/*.txt text eol=crlf\n',
    'qa/docs/manual.txt': 'a\r\nb\r\n',
  });
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'before');
  await initialize(root);
  git(root, 'add', '-A');
  expect(git(root, 'diff', '--cached', '--name-only', '--', 'qa/docs')).toBe('');
});

test.skipIf(process.platform === 'win32')('a private settings file stays private', async () => {
  const root = await workspaceWith({ '.gitignore': 'mine\n' });
  await chmod(join(root, '.gitignore'), 0o600);
  await initialize(root);
  expect((await stat(join(root, '.gitignore'))).mode & 0o777).toBe(0o600);
});
