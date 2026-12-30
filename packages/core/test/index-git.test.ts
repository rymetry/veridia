import { readFile, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  checkWorkspace,
  checkWorkspaceWithIndex,
  initializeWorkspace,
  openArtifactReader,
  queryWorkspaceStatus,
  syncWorkspaceIndex,
} from '../src/index.ts';
import { git, gitEnvironment, repositoryWith } from './git.ts';
import { everything, put } from './workspace.ts';

const now = new Date('2027-01-15T00:00:00Z');
const project = { 'qa/project.yaml': 'schemaVersion: 1\n' };
const ignore = '/.veridia/**\n';

test.each(['index.sqlite', 'index.lock', '.veridia-tmp-????????-????-????-????-????????????']
  .flatMap((name) => ['', '-wal', '-shm', '-journal'].map((suffix) => name + suffix)))(
  'uses memory without changing files when Git would include %s',
  async (name) => {
    const root = await repositoryWith({
      ...project,
      '.gitignore': ignore + '!/.veridia/' + name + '\n',
      '.veridia/index.sqlite': 'preserve me',
    });
    const before = await everything(root);
    const expected = await checkWorkspace(await openArtifactReader(root), { now });
    expect(await checkWorkspaceWithIndex(root, { now, env: gitEnvironment() })).toEqual(expected);
    expect(await everything(root)).toEqual(before);
  },
);

test('checks the actual temporary path even if the init example is ignored', async () => {
  const root = await repositoryWith({
    ...project,
    '.gitignore': ignore + '!/.veridia/.veridia-tmp-*\n/.veridia/.veridia-tmp-00000000-*\n',
  });
  const before = await everything(root);
  const result = await queryWorkspaceStatus(root, { now, env: gitEnvironment() });
  expect(result.project).toBe('invalid');
  expect(await everything(root)).toEqual(before);
});

test.each([true, false])('protects tracked entries before testing ignore rules, present=%s', async (present) => {
  const repo = await repositoryWith({
    'app/qa/project.yaml': 'schemaVersion: 1\n',
    'app/.veridia/other': 'tracked',
    'app/.veridia/index.sqlite': 'untracked',
  });
  git(repo, 'add', 'app/.veridia/other');
  const root = join(repo, 'app');
  if (!present) await unlink(join(root, '.veridia/other'));
  const before = await everything(root);
  await expect(syncWorkspaceIndex(root, { env: gitEnvironment() })).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT',
    message: '.veridia 内に Git が追跡するファイルがあります。',
    details: { path: '.veridia/other' },
  });
  expect(await everything(root)).toEqual(before);
});

test.each(['index.sqlite', 'index.sqlite-journal'])(
  'protects unstaged changes to %s after a case-only rename even with core.ignorecase=false',
  async (name) => {
    const tracked = `.Veridia/${name}`;
    const root = await repositoryWith({ ...project, '.gitignore': ignore, [tracked]: 'staged' });
    git(root, 'config', 'core.ignorecase', 'false');
    git(root, 'add', '-f', tracked);
    await rename(join(root, '.Veridia'), join(root, '.veridia'));
    await put(root, { '.veridia/index.sqlite': 'broken', [`.veridia/${name}`]: 'unsaved' });
    const before = await everything(root);
    await expect(syncWorkspaceIndex(root, { env: gitEnvironment() })).rejects.toMatchObject({
      code: 'WORKSPACE_CONFLICT',
      details: { path: tracked },
    });
    expect(await everything(root)).toEqual(before);
  },
);

test('uses memory when Git cannot be queried and respects the reader boundary', async () => {
  const root = await repositoryWith({ ...project, '.gitignore': ignore });
  const before = await everything(root);
  const reader = await openArtifactReader(root);
  const expected = await checkWorkspace(reader, { now });
  expect(await checkWorkspaceWithIndex(root, { now, env: {} })).toEqual(expected);
  expect(await everything(root)).toEqual(before);
  await put(root, { '.veridia/index.lock': 'reserved' });
  const after = await everything(root);
  expect(await checkWorkspaceWithIndex(root, { now, reader })).toEqual(expected);
  expect(await everything(root)).toEqual(after);
});

test('uses the index after init without staging files or modifying artifacts', async () => {
  const root = await repositoryWith({});
  const env = gitEnvironment();
  await initializeWorkspace(root, env, Buffer.from('schemaVersion: 1\n'));
  git(root, 'add', 'qa/project.yaml');
  const before = await everything(root);
  const status = git(root, 'status', '--porcelain');
  const hashes = await syncWorkspaceIndex(root, { env });
  expect(hashes.map(({ path }) => path)).toEqual(['qa/project.yaml']);
  expect((await readdir(join(root, '.veridia'))).sort()).toEqual(['index.lock', 'index.sqlite']);
  const index = await readFile(join(root, '.veridia/index.sqlite'));
  expect(index.subarray(68, 72).toString()).toBe('VRDI');
  expect(git(root, 'status', '--porcelain')).toBe(status);
  expect(await everything(root)).toEqual({
    ...before, '.veridia': null, '.veridia/index.lock': '', '.veridia/index.sqlite': index.toString(),
  });
});
