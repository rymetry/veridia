import { execFileSync } from 'node:child_process';
import { lstat, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { approval } from './gate-approval-fixtures.ts';
import { decision } from './gate-fixtures.ts';
import { featurePath, issued, repository } from './review-git-fixtures.ts';
import { code, openQuestion, separate, unknown } from './review-git-sources-fixtures.ts';
import { put } from './workspace.ts';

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

test.each([
  ['app', 'app'],
  ['app', 'App'],
  ['app/x', 'app'],
  ['app/x', 'App'],
  ['app/x', 'app/x'],
] as const)('refuses an unresolved file-vs-directory conflict at %s for workspace %s', async (workspace, conflictPath) => {
  const { root, env, git, review } = await repository(code, workspace);
  git('commit', '-q', '--allow-empty', '-m', 'first');
  const blob = git('hash-object', '-w', workspace + '/src/a.ts').toString().trim();
  const sibling = conflictPath + '/docs.txt';
  execFileSync('git', ['update-index', '--index-info'], {
    cwd: root, env, input: `100644 ${blob} 3\t${conflictPath}\n100644 ${blob} 2\t${sibling}\n`,
  });
  for (const gate of ['gate1', 'gate1+2'] as const) {
    const result = await review(gate);
    expect(result.diagnostics, gate).toStrictEqual([unknown]);
    expect(result, gate).not.toHaveProperty('reviewHash');
  }
  git('update-index', '--force-remove', conflictPath, sibling);

  const unrelated = workspace.includes('/') ? 'app/other' : 'app-other';
  execFileSync('git', ['update-index', '--index-info'], {
    cwd: root, env, input: `100644 ${blob} 2\t${unrelated}\n100644 ${blob} 3\t${unrelated}\n`,
  });
  issued(await review('gate1'));
  issued(await review('gate1+2'), ['src/a.ts', 'src/b.ts']);
});
