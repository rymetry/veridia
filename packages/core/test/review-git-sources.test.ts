import { existsSync } from 'node:fs';
import { lstat, rm, rmdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import * as fileOps from '../src/file-ops.ts';
import { approval } from './gate-approval-fixtures.ts';
import { decision, question } from './gate-fixtures.ts';
import { feature, featurePath, foldsCase, issued, move, refused, repository } from './review-git-fixtures.ts';
import { put } from './workspace.ts';

const code = { 'src/a.ts': 'a', 'src/b.ts': 'b' };
const openQuestion = JSON.stringify({
  schemaVersion: 1, id: 'Q-open', feature: question.feature, scope: 'plan',
  source: 'undefined_spec', question: '注文を中止できるか', status: 'open',
});
const separate = (path: string) => ({
  code: 'unexpected_file', path, pointer: '', line: null, message: '別の Git リポジトリにある正本は確認できません',
});
const unknown = {
  code: 'unexpected_file', path: 'qa', pointer: '', line: null, message: 'Git の追跡状態を確認できません',
};
const unexpanded = (path: string) => ({
  code: 'unexpected_file', path, pointer: '', line: null, message: 'Git の追跡対象が未展開です',
});
const gates = ['gate1', 'gate1+2'] as const;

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

const collected = ['qa', 'qa/features', 'qa/questions', 'qa/incompleteness', 'qa/decisions'];
test.each([
  ...collected.map(path => [path, true, true] as const),
  ...['qa/project.yaml', featurePath, 'qa/decisions/GATE1-3.yaml', 'qa/decisions/archive'].map(path => [path, true, true] as const),
  ['qa/exploratory', false, true], ['qa/exploratory/order.md', false, true],
  ['qa/defects', false, false], ['qa/defects/BUG-a.yaml', false, false],
  ['qa/generated', false, false], ['qa/generated/briefs', false, false],
  ['qa/questions-old', false, false], ['qa/questions/.archive', false, false],
] as const)('checks an unexpanded submodule at %s against the sources of each gate', async (path, planned, designed) => {
  const { git, review } = await repository(code);
  git('add', 'src');
  git('commit', '-qm', 'code');
  git('update-index', '--add', '--cacheinfo', ['160000', git('rev-parse', 'HEAD').toString().trim(), path].join());
  for (const [gate, blocked] of [['gate1', planned], ['gate1+2', designed]] as const) {
    const result = await review(gate);
    if (!blocked) {
      issued(result);
      continue;
    }
    expect(result.diagnostics).toStrictEqual([separate(path)]);
    expect(result).not.toHaveProperty('reviewHash');
  }
});

test('refuses sources in a submodule whether or not its contents are complete', async () => {
  const { home, root, git, commit, review } = await repository(code);
  commit();
  const child = join(home, 'child');
  await put(child, { 'Q-open.yaml': openQuestion });
  git('init', '-q', '--template=', child);
  git('-C', child, 'add', '--all');
  git('-C', child, 'commit', '-qm', 'question');
  git('submodule', 'add', '-q', child, 'qa/questions');
  git('commit', '-qm', 'submodule');

  const expanded = await review('gate1');
  expect(expanded.issues).toMatchObject([{ code: 'open_question', id: 'Q-open' }]);
  expect(expanded.diagnostics).toStrictEqual([separate('qa/questions')]);
  git('-C', join(root, 'qa/questions'), 'sparse-checkout', 'set', '--no-cone', '/*', '!/Q-open.yaml');
  const sparse = await review('gate1');
  git('-C', join(root, 'qa/questions'), 'sparse-checkout', 'disable');
  git('submodule', 'deinit', '-f', '--', 'qa/questions');
  for (const hidden of [sparse, await review('gate1'), await review('gate1+2')]) {
    expect(hidden.issues).toStrictEqual([]);
    expect(hidden.diagnostics).toStrictEqual([separate('qa/questions')]);
    expect(hidden).not.toHaveProperty('reviewHash');
  }

  git('rm', '-q', '--cached', 'qa/questions');
  await put(root, { 'qa/questions/Q-open.yaml': openQuestion });
  const restored = await review('gate1');
  expect(restored.diagnostics).toStrictEqual([]);
  expect(restored.issues).toMatchObject([{ code: 'open_question', id: 'Q-open' }]);
  await rm(join(root, 'qa/questions/Q-open.yaml'));
  issued(await review('gate1'));
});

test('does not restore an approval when a submodule of decisions leaves no directory behind', async () => {
  const { home, root, cwd, git, commit, read, review } = await repository(code);
  const record = approval((await read('gate1')).snapshot!, 'gate1', 1);
  await put(cwd, { ['qa/decisions/' + record.id + '.yaml']: JSON.stringify(record) });
  commit();
  expect(await review('gate1')).toMatchObject({ previous: { gate1: { validity: 'valid' } }, comparison: { inputs: 'match' } });

  const child = join(home, 'child');
  await put(child, { 'GATE1-3.yaml': JSON.stringify({ ...decision('gate1', 3), outcome: 'rejected' }) });
  git('init', '-q', '--template=', child);
  git('-C', child, 'add', '--all');
  git('-C', child, 'commit', '-qm', 'rejection');
  const path = 'qa/decisions/archive';
  git('submodule', 'add', '-q', child, path);
  const expanded = await review('gate1');
  git('submodule', 'deinit', '-f', '--', path);
  await rmdir(join(root, path));
  const removed = await review('gate1');
  expect(removed.diagnostics).toStrictEqual([separate(path)]);
  for (const result of [expanded, removed]) {
    expect(result.diagnostics).toContainEqual(separate(path));
    expect(result).toMatchObject({ previous: { gate1: { validity: 'unverified' } }, comparison: { inputs: 'unavailable' } });
    expect(result).not.toHaveProperty('reviewHash');
  }
});

test.each(['directory', 'file'])('refuses sources below an independent .git %s inside and outside Git', async kind => {
  const { home, root, git, commit, review } = await repository({ ...code, '.gitignore': '/qa/\n' });
  commit();
  const external = join(home, 'external');
  await put(external, { 'keep.txt': 'keep\n' });
  git('init', '-q', '--template=', external);
  git('-C', external, 'add', '--all');
  git('-C', external, 'commit', '-qm', 'keep');
  const head = git('-C', external, 'rev-parse', 'HEAD').toString().trim();
  vi.stubEnv('GIT_DIR', join(external, '.git'));
  vi.stubEnv('GIT_WORK_TREE', external);
  vi.stubEnv('GIT_COMMON_DIR', join(external, '.git'));
  vi.stubEnv('GIT_INDEX_FILE', join(external, '.git/index'));
  onTestFinished(() => { vi.unstubAllEnvs(); });
  for (const outer of ['git', 'raw']) {
    if (outer === 'raw') await rm(join(root, '.git'), { recursive: true, maxRetries: 10, retryDelay: 100 });
    for (const [path, planned, designed] of [
      ...collected.map(name => [name, true, true] as const), ['qa/exploratory', false, true], ['qa/defects', false, false], ['qa/generated', false, false],
    ] as const) {
      const inner = join(root, path);
      const storage = join(home, outer + path.replace('/', '-'));
      git('init', '-q', '--template=', ...(kind === 'file' ? ['--separate-git-dir=' + storage] : []), inner);
      for (const [gate, blocked] of [['gate1', planned], ['gate1+2', designed]] as const) {
        const result = await review(gate);
        expect.soft(result.diagnostics, [outer, path, gate].join()).toStrictEqual(blocked ? [separate(path)] : []);
        expect.soft(result.reviewHash === undefined, [outer, path, gate].join()).toBe(blocked);
      }
      await rm(join(inner, '.git'), { recursive: true, maxRetries: 10, retryDelay: 100 });
    }
  }
  expect(() => git('status')).toThrow();
  expect((await lstat(join(external, '.git'))).isDirectory()).toBe(true);
  expect(git('-C', external, 'rev-parse', 'HEAD').toString().trim()).toBe(head);
  expect(git('-C', external, 'status', '--porcelain').toString()).toBe('');
});

test('accepts a workspace that is itself a linked worktree or an expanded submodule', async () => {
  const { home, root, git, commit, review } = await repository(code);
  commit();
  const linked = join(home, 'linked');
  git('worktree', 'add', '-qd', linked, 'HEAD');
  const parent = join(home, 'parent');
  git('init', '-q', '--template=', parent);
  git('-C', parent, 'submodule', 'add', '-q', root, 'app');
  for (const cwd of [linked, join(parent, 'app')]) {
    issued(await review('gate1', cwd));
    issued(await review('gate1+2', cwd), ['src/a.ts', 'src/b.ts']);
  }
});

test('refuses a workspace placed inside an unexpanded submodule', async () => {
  const { git, review } = await repository(code, 'packages/app');
  git('commit', '-q', '--allow-empty', '-m', 'first');
  const commit = git('rev-parse', 'HEAD').toString().trim();
  for (const path of ['packages', 'packages/app']) {
    git('update-index', '--add', '--cacheinfo', ['160000', commit, path].join());
    expect(() => git('add', '--', 'packages/app/src/a.ts')).toThrow(/submodule/);
    const result = await review('gate1');
    expect(result.diagnostics).toStrictEqual([unknown]);
    expect(result).not.toHaveProperty('reviewHash');
    git('update-index', '--force-remove', path);
  }
  git('update-index', '--add', '--cacheinfo', ['160000', commit, 'packages/other'].join());
  issued(await review('gate1'));
  git('update-index', '--force-remove', 'packages/other');
  git('update-index', '--add', '--cacheinfo', ['100644', git('hash-object', '-w', 'packages/app/src/a.ts').toString().trim(), 'packages/app'].join());
  issued(await review('gate1'));
});

const long = 'x'.repeat(300);

test.each([
  ['app', 'App', 'true', true], ['app/sub', 'App/sub', 'true', true], ['app/sub', 'App', 'true', true],
  ['app', 'App', 'false', false], ['app/sub', 'App', 'false', false], ['ö', 'Ö', 'true', false],
] as const)('refuses workspace %s inside a submodule tracked as %s (ignorecase=%s)', async (path, tracked, fold, sameGitName) => {
  const { root, git, review } = await repository(code, path, { 'core.ignorecase': fold });
  git('commit', '-q', '--allow-empty', '-m', 'first');
  const commit = git('rev-parse', 'HEAD').toString().trim();
  git('update-index', '--add', '--cacheinfo', ['160000', commit, tracked].join());
  const inside = sameGitName || existsSync(join(root, tracked));
  for (const gate of gates) {
    const result = await review(gate);
    expect.soft(result.diagnostics, gate).toStrictEqual(inside ? [unknown] : []);
    expect.soft(result.reviewHash === undefined, gate).toBe(inside);
  }
  git('update-index', '--force-remove', tracked);

  const blob = git('hash-object', '-w', path + '/src/a.ts').toString().trim();
  for (const [mode, oid, other] of [
    ['160000', commit, tracked + '-other'], ['160000', commit, tracked.slice(0, -1) || 'o'], ['160000', commit, long],
    ['100644', blob, tracked],
  ] as const) {
    git('update-index', '--add', '--cacheinfo', [mode, oid, other].join());
    issued(await review('gate1'));
    git('update-index', '--force-remove', other);
  }
});

test.each([
  ['qa/decisions/GATE1-3.yml', 'qa/decisions/GATE1-3.yml'], ['qa/decisions/archive/GATE1-3.yaml', 'qa/decisions/archive'],
])('does not restore an approval when the misplaced decision %s is omitted', async (path, listed) => {
  const { cwd, git, commit, read, review } = await repository(code);
  const record = approval((await read('gate1')).snapshot!, 'gate1', 1);
  await put(cwd, { ['qa/decisions/' + record.id + '.yaml']: JSON.stringify(record) });
  commit();
  const approved = await review('gate1');
  issued(approved);
  expect(approved).toMatchObject({ previous: { gate1: { validity: 'valid' } }, comparison: { inputs: 'match' } });

  await put(cwd, { [path]: JSON.stringify({ ...decision('gate1', 3), outcome: 'rejected' }) });
  commit();
  const unread = { previous: { gate1: { validity: 'unverified', issues: [] } }, comparison: { inputs: 'unavailable' } };
  const expanded = await review('gate1');
  expect(expanded.diagnostics).toMatchObject([{ path: listed, code: 'unexpected_file' }]);
  expect(expanded).toMatchObject(unread);
  git('update-index', '--skip-worktree', '--', path);
  expect(await review('gate1')).toStrictEqual(expanded);
  git('update-index', '--no-skip-worktree', '--', path);

  git('sparse-checkout', 'set', '--no-cone', '/*', '!/' + path);
  expect(existsSync(join(cwd, listed))).toBe(false);
  const omitted = await review('gate1');
  expect(omitted.diagnostics).toStrictEqual([unexpanded(listed)]);
  expect(omitted).toMatchObject(unread);
  expect(omitted).not.toHaveProperty('reviewHash');
});

test.each(['true', 'false'])('recognizes omitted sources under another spelling with ignorecase=%s', async fold => {
  const { root, git, commit, review } = await repository(code, '.', { 'core.ignorecase': fold });
  commit();
  const same = fold === 'true' || foldsCase(root);
  const oid = git('rev-parse', 'HEAD').toString().trim();
  const blob = git('rev-parse', 'HEAD:src/a.ts').toString().trim();
  for (const [mode, tracked, expected] of [
    ['100644', 'QA/questions/Q-open.yaml', unexpanded('qa/questions/Q-open.yaml')],
    ['100644', 'qa/Decisions/GATE1-Past.yaml', unexpanded('qa/decisions/GATE1-Past.yaml')],
    ['160000', 'QA/questions', separate('qa/questions')],
  ] as const) {
    git('update-index', '--add', '--cacheinfo', [mode, mode === '160000' ? oid : blob, tracked].join());
    if (mode === '100644') git('update-index', '--skip-worktree', '--', tracked);
    const result = await review('gate1');
    expect.soft(result.diagnostics, tracked).toStrictEqual(same ? [expected] : []);
    expect.soft(result.reviewHash === undefined, tracked).toBe(same);
    git('update-index', '--force-remove', tracked);
  }
  issued(await review('gate1'));
});

test.each([
  ['qa/questions', 'qa/que\u017ftions'], ['qa/incompleteness', 'qa/incompletene\u00df'],
])('refuses a submodule of %s tracked as %s where the disk takes both for one directory', async (directory, tracked) => {
  const { root, git, review } = await repository({ ...code, [directory + '/.gitkeep']: '' });
  git('add', 'src');
  git('commit', '-qm', 'code');
  const oid = git('rev-parse', 'HEAD').toString().trim();
  git('update-index', '--add', '--cacheinfo', ['160000', oid, tracked].join());
  const same = existsSync(join(root, tracked));
  for (const gate of gates) {
    const result = await review(gate);
    expect.soft(result.diagnostics, gate).toStrictEqual(same ? [separate(directory)] : []);
    expect.soft(result.reviewHash === undefined, gate).toBe(same);
  }
  git('update-index', '--force-remove', tracked);
  git('update-index', '--add', '--cacheinfo', ['160000', oid, tracked + '-old'].join());
  issued(await review('gate1'));
});

test.each(['true', 'false'])('refuses an alias of an absent source directory only where the disk ignores case (ignorecase=%s)', async fold => {
  const { root, git, commit, review } = await repository(code, '.', { 'core.ignorecase': fold });
  commit();
  const oid = git('rev-parse', 'HEAD').toString().trim();
  const same = foldsCase(root);
  for (const [tracked, known] of [['qa/que\u017ftions', same], ['qa/dec\u0131sions', false], ['qa/資料', false]] as const) {
    git('update-index', '--add', '--cacheinfo', ['160000', oid, tracked].join());
    const result = await review('gate1');
    expect.soft(result.diagnostics, tracked).toStrictEqual(known ? [separate('qa/questions')] : []);
    expect.soft(result.reviewHash === undefined, tracked).toBe(known);
    git('update-index', '--force-remove', tracked);
  }
});

test('diagnoses a submodule that cannot be told apart from a source directory', async () => {
  const { root, git, review } = await repository({ ...code, 'qa/questions/.gitkeep': '' });
  git('add', 'src');
  git('commit', '-qm', 'code');
  const tracked = 'qa/que\u017ftions';
  git('update-index', '--add', '--cacheinfo', ['160000', git('rev-parse', 'HEAD').toString().trim(), tracked].join());
  const identity = fileOps.entryIdentity;
  const spy = vi.spyOn(fileOps, 'entryIdentity').mockImplementation(async path => {
    if (path === join(root, tracked)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return identity(path);
  });
  onTestFinished(() => { spy.mockRestore(); });
  const result = await review('gate1');
  expect(result.diagnostics).toStrictEqual([unknown]);
  expect(result).not.toHaveProperty('reviewHash');
});

test('does not overlook an omitted link in place of a source directory', async () => {
  const { root, git, commit, review } = await repository({ ...code, 'other/Q-open.yaml': openQuestion });
  await symlink('../other', join(root, 'qa/questions'), 'dir');
  git('config', 'core.symlinks', 'true');
  commit();
  git('sparse-checkout', 'set', '--no-cone', '/*', '!/qa/questions');
  expect(existsSync(join(root, 'qa/questions'))).toBe(false);
  const result = await review('gate1');
  expect(result.diagnostics).toStrictEqual([unexpanded('qa/questions')]);
  expect(result).not.toHaveProperty('reviewHash');
});

test('ignores sibling and unwatched names too long for the file system', async () => {
  const { cwd, git, commit, review } = await repository({ ...code, [featurePath]: feature('src/*.ts') }, 'app');
  commit();
  const before = await review('gate1+2');
  issued(before, ['src/a.ts', 'src/b.ts']);
  const oid = git('rev-parse', 'HEAD:app/src/a.ts').toString().trim();
  for (const path of [long + '/a.ts', 'app/src/' + long + '.md', 'app/' + long + '/a.ts']) {
    git('update-index', '--add', '--cacheinfo', ['100644', oid, path].join());
    issued(await review('gate1'));
    expect(await review('gate1+2')).toStrictEqual(before);
  }
  git('commit', '-qm', 'long names');
  await put(cwd, { [featurePath]: feature('src/a.ts') });
  const narrowed = await review('gate1+2');
  issued(narrowed, ['src/a.ts', 'src/b.ts']);
  expect(narrowed.watch).toMatchObject({ baseline: { previousPaths: ['src/*.ts'] } });
});

// Windows では、長すぎる名前も存在しない名前と同じエラーになる。
test.skipIf(process.platform === 'win32')('does not take a watched name that cannot be checked out for a deletion', async () => {
  const { root, git, commit, review } = await repository(code);
  commit();
  const oid = git('rev-parse', 'HEAD:src/a.ts').toString().trim();
  for (const path of ['src/' + long + '.ts', 'src/' + long + '/a.ts']) {
    git('update-index', '--add', '--cacheinfo', ['100644', oid, path].join());
    refused(await review('gate1+2'), 'code_unavailable');
    issued(await review('gate1'));
    git('update-index', '--force-remove', path);
  }
  await rm(join(root, 'src/b.ts'));
  issued(await review('gate1+2'), ['src/a.ts']);
});

test.each(['EACCES', 'EPERM', 'EIO'])('diagnoses an unreadable candidate instead of skipping it or crashing (%s)', async code => {
  const { root, commit, review } = await repository({ 'src/a.ts': 'a' }, 'app');
  await put(root, { 'docs/readme': 'docs' });
  commit();
  const before = await review('gate1');
  issued(before);
  const identity = fileOps.entryIdentity;
  const spy = vi.spyOn(fileOps, 'entryIdentity').mockImplementation(async path => {
    if (path === join(root, 'docs')) throw Object.assign(new Error(code), { code });
    return identity(path);
  });
  onTestFinished(() => { spy.mockRestore(); });
  for (const gate of gates) {
    const result = await review(gate);
    expect(result.diagnostics).toStrictEqual([unknown]);
    expect(result).not.toHaveProperty('reviewHash');
  }
  spy.mockRestore();
  expect(await review('gate1')).toStrictEqual(before);
});

test('diagnoses a source directory whose Git boundary cannot be inspected', async () => {
  const { root, commit, review } = await repository(code);
  commit();
  const { kind } = fileOps.nodeFileOps;
  const spy = vi.spyOn(fileOps.nodeFileOps, 'kind').mockImplementation(async path => {
    if (path === join(root, 'qa/questions/.git')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return kind(path);
  });
  onTestFinished(() => { spy.mockRestore(); });
  const result = await review('gate1');
  expect(result.diagnostics).toStrictEqual([unknown]);
  expect(result).not.toHaveProperty('reviewHash');
});

test('does not let a regular file mask a deep sparse-omitted decision, question or project entry', async () => {
  const { cwd, git, commit, read, review } = await repository(code);
  const record = approval((await read('gate1')).snapshot!, 'gate1', 1);
  const rejected = JSON.stringify({ ...decision('gate1', 3), outcome: 'rejected' });

  // 1. 深い未展開の拒否決裁を手前の承認ファイルで打ち消せない。
  await put(cwd, { 'qa/decisions/GATE1-1.yaml/GATE1-3.yaml': rejected });
  commit();
  git('sparse-checkout', 'set', '--no-cone', '/*', '!/qa/decisions/GATE1-1.yaml/');
  await put(cwd, { 'qa/decisions/GATE1-1.yaml': JSON.stringify(record) });
  const maskedDecision = await review('gate1');
  expect(maskedDecision.diagnostics).toStrictEqual([unexpanded('qa/decisions/GATE1-1.yaml')]);
  expect(maskedDecision).toMatchObject({
    previous: { gate1: { validity: 'unverified', issues: [] } },
    comparison: { inputs: 'unavailable' },
  });
  expect(maskedDecision).not.toHaveProperty('reviewHash');

  // 通常の浅いファイルが skip-worktree でも展開済みなら未展開扱いにしない。
  git('sparse-checkout', 'disable');
  git('rm', '-rq', '--', 'qa/decisions/GATE1-1.yaml');
  await put(cwd, { 'qa/decisions/GATE1-1.yaml': JSON.stringify(record) });
  commit();
  git('update-index', '--skip-worktree', '--', 'qa/decisions/GATE1-1.yaml');
  issued(await review('gate1'));
  git('update-index', '--no-skip-worktree', '--', 'qa/decisions/GATE1-1.yaml');

  // 2. 深い未展開の未裁定質問を手前の回答済みファイルで打ち消せない。
  await put(cwd, { 'qa/questions/Q-1.yaml/Q-open.yaml': openQuestion });
  commit();
  git('sparse-checkout', 'set', '--no-cone', '/*', '!/qa/questions/Q-1.yaml/');
  await put(cwd, { 'qa/questions/Q-1.yaml': JSON.stringify({ ...question, id: 'Q-1' }) });
  const maskedQuestion = await review('gate1');
  expect(maskedQuestion.diagnostics).toStrictEqual([unexpanded('qa/questions/Q-1.yaml')]);
  expect(maskedQuestion).not.toHaveProperty('reviewHash');
  git('sparse-checkout', 'disable');
  git('rm', '-rq', '--', 'qa/questions/Q-1.yaml');

  // 3. 深い未展開の qa/project.yaml/hidden.yaml を手前の qa/project.yaml で打ち消せない。
  const projectText = JSON.stringify(JSON.parse(git('show', 'HEAD:qa/project.yaml').toString()));
  git('rm', '-q', '--', 'qa/project.yaml');
  await put(cwd, { 'qa/project.yaml/hidden.yaml': 'hidden: true\n' });
  commit();
  git('sparse-checkout', 'set', '--no-cone', '/*', '!/qa/project.yaml/');
  await put(cwd, { 'qa/project.yaml': projectText });
  const maskedProject = await review('gate1');
  expect(maskedProject.diagnostics).toStrictEqual([unexpanded('qa/project.yaml')]);
  expect(maskedProject).not.toHaveProperty('reviewHash');
});
