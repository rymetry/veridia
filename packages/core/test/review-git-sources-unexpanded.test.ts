import { existsSync } from 'node:fs';
import { rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import * as fileOps from '../src/file-ops.ts';
import { approval } from './gate-approval-fixtures.ts';
import { decision, question } from './gate-fixtures.ts';
import { feature, featurePath, foldsCase, issued, refused, repository } from './review-git-fixtures.ts';
import { code, openQuestion, separate, unknown } from './review-git-sources-fixtures.ts';
import { put } from './workspace.ts';

const unexpanded = (path: string) => ({
  code: 'unexpected_file', path, pointer: '', line: null, message: 'Git の追跡対象が未展開です',
});
const gates = ['gate1', 'gate1+2'] as const;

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
