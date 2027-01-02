import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { feature, featurePath, issued, move, refused, repository } from './review-git-fixtures.ts';
import { code } from './review-git-sources-fixtures.ts';
import { put } from './workspace.ts';

test.each([
  ['160000', false], ['120000', false], ['100644', true], ['100755', true],
])('only treats a regular file at qa in HEAD as an empty former scope (mode %s)', async (mode, empty) => {
  const { root, git, review } = await repository({ ...code, [featurePath]: feature('src/a.ts') });
  git('add', 'src');
  git('commit', '-qm', 'code');
  const oid = git('rev-parse', mode === '160000' ? 'HEAD' : 'HEAD:src/a.ts').toString().trim();
  git('update-index', '--add', '--cacheinfo', [mode, oid, 'qa'].join());
  git('commit', '-qm', 'former qa');
  git('update-index', '--force-remove', 'qa');
  git('add', 'qa');
  const result = await review('gate1+2');
  if (empty) {
    issued(result, ['src/a.ts']);
    expect(result.watch).toMatchObject({ baseline: { previousPaths: [] } });
  } else refused(result, 'paths_unknown');
  await put(root, { 'src/b.ts': 'changed' });
  expect((await review('gate1+2')).reviewHash).toBe(result.reviewHash);
  issued(await review('gate1'));
});

test.each([
  ['160000', false], ['120000', false], ['100644', true],
])('applies the same rule to the workspace directory itself (mode %s)', async (mode, empty) => {
  const { git, review } = await repository({ ...code, [featurePath]: feature('src/a.ts') }, 'app');
  git('commit', '-q', '--allow-empty', '-m', 'first');
  const oid = mode === '160000' ? git('rev-parse', 'HEAD') : git('hash-object', '-w', 'app/src/a.ts');
  git('update-index', '--add', '--cacheinfo', [mode, oid.toString().trim(), 'app'].join());
  git('commit', '-qm', 'former app');
  git('update-index', '--force-remove', 'app');
  git('add', 'app');
  const result = await review('gate1+2');
  if (empty) {
    issued(result, ['src/a.ts']);
    expect(result.watch).toMatchObject({ baseline: { previousPaths: [] } });
  } else refused(result, 'paths_unknown');
});

test.each([['100644', true], ['120000', false]])(
  'finds the former tree beside a case variant that is not a tree (mode %s)', async (mode, found) => {
    const { cwd, git, review } = await repository({ ...code, [featurePath]: feature('src/*.ts') }, 'app', { 'core.ignorecase': 'false' });
    git('add', 'app');
    const oid = git('rev-parse', ':app/src/a.ts').toString().trim();
    git('update-index', '--add', '--cacheinfo', [mode, oid, 'APP'].join());
    git('commit', '-qm', 'both');
    git('update-index', '--force-remove', 'APP');
    git('config', 'core.ignorecase', 'true');
    await put(cwd, { [featurePath]: feature('src/a.ts') });
    const result = await review('gate1+2');
    if (found) {
      issued(result, ['src/a.ts', 'src/b.ts']);
      expect(result.watch).toMatchObject({ baseline: { previousPaths: ['src/*.ts'] } });
    } else refused(result, 'paths_unknown');
  },
);

test.each([
  ['App', 'app', '120000', 'false', false], ['App', 'app', '160000', 'false', false], ['App', 'app', '100644', 'false', true],
  ['App', 'app', '120000', 'true', false], ['App/Sub', 'App/sub', '120000', 'false', false], ['App/Sub', 'App/sub', '100644', 'false', true],
] as const)('checks workspace %s against its former entry %s (mode %s, ignorecase=%s)', async (path, former, mode, fold, empty) => {
  const { root, git, review } = await repository({ ...code, [featurePath]: feature('src/a.ts') }, path, { 'core.ignorecase': fold });
  git('commit', '-q', '--allow-empty', '-m', 'first');
  const oid = mode === '160000' ? git('rev-parse', 'HEAD') : git('hash-object', '-w', path + '/src/a.ts');
  git('update-index', '--add', '--cacheinfo', [mode, oid.toString().trim(), former].join());
  git('commit', '-qm', 'former entry');
  git('update-index', '--force-remove', former);
  const result = await review('gate1+2');
  if (empty || (fold === 'false' && !existsSync(join(root, former)))) {
    issued(result, ['src/a.ts']);
    expect(result.watch).toMatchObject({ baseline: { previousPaths: [] } });
  } else refused(result, 'paths_unknown');
});

test.each([
  [['100644', 'App/' + featurePath], ['120000', 'APP']], [['100644', 'app'], ['120000', 'APP']],
  [['100644', 'app/' + featurePath], ['160000', 'APP']], [['100644', 'app/' + featurePath], ['100644', 'APP/' + featurePath]],
] as const)('refuses ambiguous former entries of the workspace (%j, %j)', async (...former) => {
  const { root, git, review } = await repository({ ...code, [featurePath]: feature('src/a.ts') }, 'app', { 'core.ignorecase': 'false' });
  git('commit', '-q', '--allow-empty', '-m', 'first');
  const commit = git('rev-parse', 'HEAD').toString().trim();
  const blob = git('hash-object', '-w', 'app/' + featurePath).toString().trim();
  for (const [mode, path] of former) {
    git('update-index', '--add', '--cacheinfo', [mode, mode === '160000' ? commit : blob, path].join());
  }
  git('commit', '-qm', 'former entries');
  for (const [, path] of former) git('update-index', '--force-remove', path);
  const result = await review('gate1+2');
  if (existsSync(join(root, 'APP'))) refused(result, 'paths_unknown');
  else issued(result, ['src/a.ts']);
});

test.each([
  ['.', 'qa', 'QA'], ['.', 'qa/features', 'qa/Features'], ['app', 'qa/features', 'qa/Features'],
])('keeps the former watch scope in workspace %s when %s was %s in HEAD', async (path, current, former) => {
  const { cwd, commit, review } = await repository(
    { ...code, [featurePath]: feature('src/*.ts') }, path, { 'core.ignorecase': 'false' },
  );
  await move(cwd, current, former);
  commit();
  const same = existsSync(join(cwd, current));
  await move(cwd, former, current);
  await put(cwd, { [featurePath]: feature('src/a.ts') });
  const before = await review('gate1+2');
  issued(before, same ? ['src/a.ts', 'src/b.ts'] : ['src/a.ts']);
  expect(before.watch).toMatchObject({ baseline: { previousPaths: same ? ['src/*.ts'] : [] } });
  await put(cwd, { 'src/b.ts': 'changed' });
  expect((await review('gate1+2')).reviewHash === before.reviewHash).toBe(!same);
});

test.each([
  ['QA', '100644', false, []], ['QA', '120000', false, null], ['QA', '160000', false, null],
  ['qa/FEATURES', '100644', false, null], ['qa/FEATURES', '120000', false, null], ['qa/FEATURES', '160000', false, null],
  ['QA', '120000', true, ['src/*.ts']], ['QA', '160000', true, null], ['QA/features/order.yaml', '100644', true, null],
  ['qa/FEATURES', '100644', true, ['src/*.ts']], ['qa/FEATURES', '120000', true, ['src/*.ts']], ['qa/FEATURES', '160000', true, null],
] as const)('applies the rules for former entries to %s in HEAD (mode %s, beside the sources: %s)', async (former, mode, beside, paths) => {
  const { root, cwd, git, review } = await repository({ ...code, [featurePath]: feature('src/*.ts') }, '.', { 'core.ignorecase': 'false' });
  git('commit', '-q', '--allow-empty', '-m', 'first');
  git('add', 'src', ...(beside ? ['qa'] : []));
  const oid = git('rev-parse', mode === '160000' ? 'HEAD' : ':src/a.ts').toString().trim();
  git('update-index', '--add', '--cacheinfo', [mode, oid, former].join());
  git('commit', '-qm', 'former entry');
  git('update-index', '--force-remove', former);
  await put(cwd, { [featurePath]: feature('src/a.ts') });
  const expected = existsSync(join(root, former)) ? paths : beside ? ['src/*.ts'] : [];
  const result = await review('gate1+2');
  if (!expected) return refused(result, 'paths_unknown');
  issued(result, expected.length ? ['src/a.ts', 'src/b.ts'] : ['src/a.ts']);
  expect(result.watch).toMatchObject({ baseline: { previousPaths: expected } });
});

test('does not treat an aliased former submodule as a new workspace', async () => {
  const { root, git, review } = await repository({ ...code, [featurePath]: feature('src/a.ts') }, 'Ö/app');
  git('commit', '-q', '--allow-empty', '-m', 'first');
  git('update-index', '--add', '--cacheinfo', ['160000', git('rev-parse', 'HEAD').toString().trim(), 'Ö'].join());
  git('commit', '-qm', 'submodule');
  git('update-index', '--force-remove', 'Ö');
  await move(root, 'Ö', 'ö');
  const result = await review('gate1+2', join(root, 'ö/app'));
  if (existsSync(join(root, 'Ö'))) refused(result, 'paths_unknown');
  else issued(result, ['src/a.ts']);
});
