import { rename, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { calculateReview, openArtifactReader, readReviewInput, reviewWatchPaths } from '../src/index.ts';
import { nodeFileOps } from '../src/file-ops.ts';
import { approval, watched } from './gate-approval-fixtures.ts';
import { featureText, now, plan } from './gate-fixtures.ts';
import { openAs } from './git.ts';
import { feature, featurePath, issued, oldFeaturePath, review, workspace } from './review-watch-fixtures.ts';
import { put } from './workspace.ts';

test('restores the former scope by feature ID in a parent repository and a linked worktree', async () => {
  const oldPaths = ['src/*.ts'];
  const currentPaths = ['src/a.ts'];
  const { cwd, root, env, git } = await workspace({
    [featurePath]: feature(['other/**'], 'FEAT-other'),
    [oldFeaturePath]: feature(oldPaths),
    'src/a.ts': 'a\n',
    'src/b.ts': 'b\n',
  }, 'repo/app');
  const repo = join(root, 'repo');
  const worktree = join(root, 'linked');
  git('init', '-q', '--template=', repo);
  git('-C', repo, 'config', 'core.autocrlf', 'false');
  await put(repo, { '.gitattributes': 'app/src/*.ts text\n', 'src/outside.ts': 'outside\n' });
  git('-C', repo, 'add', '--all');
  git('-C', repo, 'commit', '-qm', 'test fixture');
  git('-C', repo, 'worktree', 'add', '-qd', worktree, 'HEAD');

  const linkedApp = join(worktree, 'app');
  for (const app of [cwd, linkedApp]) {
    await rm(join(app, oldFeaturePath));
    await put(app, { [featurePath]: feature(currentPaths), 'src/b.ts': 'b\r\n' });
  }
  const expected = reviewWatchPaths({
    environment: { kind: 'git', source: 'HEAD', previousPaths: oldPaths },
    files: ['src/a.ts', 'src/b.ts'].map(path => ({ path, bytes: git('show', `HEAD:app/${path}`) })),
  }, currentPaths);
  const parent = await review(cwd, env);
  const linked = await review(linkedApp, env);
  expect(parent.watch).toStrictEqual(expected);
  expect(linked.watch).toStrictEqual(expected);
  expect(issued(parent)).toBe(issued(linked));

  await put(linkedApp, { 'src/b.ts': 'changed outside the narrowed scope\n' });
  expect(issued(await review(linkedApp, env))).not.toBe(issued(linked));
});

test('binds additions, removals, renames and edits while excluding managed trees', async () => {
  const source = 'src/a.ts';
  const added = 'src/new.ts';
  const renamed = 'src/renamed.ts';
  const { cwd, env, init, commit } = await workspace({
    [featurePath]: feature(['**/*', '.veridia/**']),
    [source]: 'a\n',
  });
  init();
  commit();
  const original = await review(cwd, env);
  expect(original.watch).toMatchObject({ ok: true, matches: [source] });
  await put(cwd, { 'qa/notes.txt': 'not source', '.veridia/local.txt': 'not source' });
  expect((await review(cwd, env)).watch).toStrictEqual(original.watch);

  await put(cwd, { [added]: 'new\n' });
  const addition = await review(cwd, env);
  expect(addition.watch).toMatchObject({ ok: true, matches: [source, added] });
  expect(issued(addition)).not.toBe(issued(original));
  await rm(join(cwd, added));
  expect(issued(await review(cwd, env))).toBe(issued(original));

  await rename(join(cwd, source), join(cwd, renamed));
  const afterRename = await review(cwd, env);
  expect(afterRename.watch).toMatchObject({ ok: true, matches: [renamed] });
  expect(issued(afterRename)).not.toBe(issued(original));
  await put(cwd, { [renamed]: 'edited\n' });
  expect(issued(await review(cwd, env))).not.toBe(issued(afterRename));
  await rm(join(cwd, renamed));
  const deletion = await review(cwd, env);
  expect(deletion.watch).toMatchObject({ ok: true, matches: [] });
  expect(issued(deletion)).not.toBe(issued(original));
});

test('uses the last approval scope when narrowing both outside Git and with a different scope in HEAD', async () => {
  const oldPaths = ['src/*.ts'];
  const currentPaths = ['src/a.ts'];
  const prior = approval(watched(oldPaths), 'gate1+2', 1);
  const { cwd, env, init, commit } = await workspace({
    [featurePath]: feature(currentPaths),
    [`qa/decisions/${prior.id}.yaml`]: JSON.stringify(prior),
    'src/a.ts': 'a\n',
    'src/b.ts': 'b\n',
  });
  const result = await review(cwd, env);
  expect(result.watch).toMatchObject({
    ok: true, baseline: { method: 'raw', previousPaths: oldPaths, currentPaths }, matches: ['src/a.ts', 'src/b.ts'],
  });
  await put(cwd, { 'src/b.ts': 'b\r\n' });
  const changed = await review(cwd, env);
  expect(issued(changed)).not.toBe(issued(result));

  init();
  await put(cwd, { [featurePath]: feature(['head/**']), 'head/c.ts': 'HEAD only\n' });
  commit();
  await put(cwd, { [featurePath]: feature(currentPaths) });
  const migrated = await review(cwd, env);
  expect(migrated.watch).toMatchObject({
    ok: true, baseline: { method: 'git', previousPaths: oldPaths, currentPaths }, matches: ['src/a.ts', 'src/b.ts'],
  });
  expect(issued(migrated)).not.toBe(issued(changed));
});

test('treats a feature absent from readable HEAD as new', async () => {
  const code = 'src/a.ts';
  const { cwd, env, init, commit } = await workspace({
    [featurePath]: feature(['other/**'], 'FEAT-other'),
    [code]: 'a\n',
  });
  init();
  commit();
  await put(cwd, { [featurePath]: featureText });
  const result = await review(cwd, env);
  expect(result.watch).toMatchObject({ ok: true, matches: [code], baseline: { method: 'git', previousPaths: [] } });
  issued(result);
});

test.each(['invalid definition', 'missing blob'])('rejects an unreadable old scope (%s)', async kind => {
  const { cwd, env, git, init, commit } = await workspace({
    [featurePath]: kind === 'invalid definition' ? feature([]) : featureText,
    'src/a.ts': 'a\n',
  });
  init();
  commit();
  if (kind === 'missing blob') {
    const object = git('rev-parse', `HEAD:${featurePath}`).toString().trim();
    await rm(join(cwd, '.git', 'objects', object.slice(0, 2), object.slice(2)));
  }
  await put(cwd, { [featurePath]: featureText });
  const result = await review(cwd, env);
  expect(result.watch).toStrictEqual({ ok: false, reason: 'paths_unknown' });
  expect(result.reviewHash).toBeUndefined();
});

test('does not infer a raw workspace from an unreadable parent', async () => {
  const { cwd, env, root } = await workspace({ 'src/a.ts': 'a\n' });
  const kind = nodeFileOps.kind;
  const spy = vi.spyOn(nodeFileOps, 'kind').mockImplementation(async path => {
    if (path === join(root, '.git')) throw new Error('access denied');
    return kind(path);
  });
  onTestFinished(() => { spy.mockRestore(); });
  const result = await review(cwd, env);
  expect(result.watch).toStrictEqual({ ok: false, reason: 'environment_unknown' });
  expect(result).not.toHaveProperty('reviewHash');
});

test.each(['malformed .git file', 'Git absent from PATH'])('rejects unknown Git state (%s)', async kind => {
  const { cwd, env, root, init } = await workspace({ 'src/a.ts': 'a\n' });
  if (kind === 'malformed .git file') await put(cwd, { '.git': 'gitdir: missing\n' });
  else init();
  const result = await review(cwd, kind === 'malformed .git file' ? env : { ...env, PATH: join(root, 'missing') });
  expect(result.watch).toStrictEqual({ ok: false, reason: 'environment_unknown' });
  expect(result.reviewHash).toBeUndefined();
});

test('distinguishes a missing source from a matched link that cannot be read as a source file', async () => {
  const { cwd, env } = await workspace({ [featurePath]: feature(['src/linked.ts']), 'src/target/secret.ts': 'outside scope' });
  const empty = await review(cwd, env);
  expect(empty.watch).toMatchObject({ ok: true, matches: [] });
  issued(empty);

  await openAs(cwd, 'src/linked.ts', 'src/target');
  const result = await review(cwd, env);
  expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  expect(result.reviewHash).toBeUndefined();
});

test('collects just matching files without entering managed trees, Git metadata or irrelevant links', async () => {
  const paths = ['src/**', 'qa/**', '.veridia/**', 'src/.git/**', 'lib/nested/**'];
  const { cwd, env } = await workspace({
    [featurePath]: feature(paths), 'src/a.ts': '12', 'outside/.git/HEAD': 'ref',
    '.veridia/index.sqlite': 'not a database', 'lib/nested': 'file at a directory prefix',
  });
  await openAs(cwd, 'unrelated', 'src');
  const reader = await openArtifactReader(cwd);
  const request = { cwd, env, featureId: plan.featureId, gate: 'gate1+2' } as const;
  const input = await readReviewInput(reader, request);
  expect(input.snapshot?.watch.files).toStrictEqual([{ path: 'src/a.ts', bytes: Buffer.from('12') }]);
  await put(cwd, { 'src/.git/HEAD': 'ref' });
  expect((await review(cwd, env)).watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  await rm(join(cwd, 'src/.git'), { recursive: true });
  await openAs(cwd, 'src/linked', 'qa');
  const failed = await readReviewInput(reader, request);
  expect(failed.snapshot?.watch.files).toBe('unavailable');
  expect(calculateReview(failed, now)).not.toHaveProperty('reviewHash');
});

test('ignores hidden markers when loading features from HEAD', async () => {
  const { cwd, env, init, commit } = await workspace({ 'qa/features/.gitkeep': '' });
  init();
  commit();
  const result = await review(cwd, env);
  expect(result.watch).toMatchObject({ ok: true, baseline: { previousPaths: plan.watchPaths } });
  issued(result);
});

test('does not fall back to the parent repository past a broken inner repository', async () => {
  const { cwd, env, root, init, git } = await workspace();
  git('init', '-q', '--template=', root);
  init();
  await put(cwd, { '.git/HEAD': 'broken\n' });
  const result = await review(cwd, env);
  expect(result.watch).toStrictEqual({ ok: false, reason: 'environment_unknown' });
  expect(result).not.toHaveProperty('reviewHash');
});

test('retains the earlier scope for showing the last decision without extending the new baseline', async () => {
  const paths = ['src/a.ts'];
  const approved = watched(paths);
  const input = { ...approved, watch: { ...approved.watch, environment: {
    kind: 'git', source: 'HEAD', previousPaths: ['src/*.ts'],
  } as const } };
  const prior = approval(input, 'gate1+2', 1);
  const { cwd, env, init } = await workspace({
    [featurePath]: feature(paths), [`qa/decisions/${prior.id}.yaml`]: JSON.stringify(prior),
    'src/a.ts': 'a', 'src/b.ts': 'b', 'src/c.ts': 'c',
  });
  init();
  const result = await review(cwd, env);
  expect(result.watch).toMatchObject({ ok: true, matches: paths, baseline: { previousPaths: paths } });
  expect(result.previous?.gate2?.monitoring?.comparison).toBe('match');
  await put(cwd, { 'src/b.ts': 'changed' });
  const updated = await review(cwd, env);
  expect(updated.watch).toStrictEqual(result.watch);
  expect(updated.previous?.gate2?.monitoring?.comparison).toBe('drift');
});

test('distinguishes a disappearing file from an initially empty watch scope', async () => {
  const { cwd, env } = await workspace({ 'src/file.ts': 'present' });
  const read = nodeFileOps.read;
  const spy = vi.spyOn(nodeFileOps, 'read').mockImplementation(async path =>
    path === join(cwd, 'src/file.ts') ? undefined : read(path));
  onTestFinished(() => { spy.mockRestore(); });
  const input = await readReviewInput(await openArtifactReader(cwd), { cwd, env, gate: 'gate1+2', featureId: plan.featureId });
  expect(input.snapshot?.watch.files).toBe('unavailable');
  expect(calculateReview(input, now).watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
});

test('refuses a link anywhere along a watched prefix', async () => {
  const { cwd, env } = await workspace({
    [featurePath]: feature(['src/shared/*.ts']), 'lib/example.ts': 'export {}',
  });
  await openAs(cwd, 'src', 'lib');
  const result = await review(cwd, env);
  expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  expect(result).not.toHaveProperty('reviewHash');
});

test('discovers a worktree configured by an ancestor Git directory without a dot-git marker', async () => {
  const { cwd, env, root, git, commit } = await workspace({
    [featurePath]: feature(['src/*.ts']), 'src/b.ts': 'one',
  }, 'repo/app');
  const repo = join(root, 'repo');
  git('init', '--bare', '--template=', '-q', repo);
  git('--git-dir=' + repo, 'config', 'core.bare', 'false');
  git('--git-dir=' + repo, 'config', 'core.worktree', 'app');
  commit();
  await put(cwd, { [featurePath]: feature(['src/a.ts']) });
  const before = await review(cwd, env);
  expect(before.watch).toMatchObject({
    ok: true, matches: ['src/b.ts'], baseline: { method: 'git', previousPaths: ['src/*.ts'] },
  });
  await put(cwd, { 'src/b.ts': 'two' });
  expect(issued(await review(cwd, env))).not.toBe(issued(before));
});

test('does not reject a readable old definition for an identifiable unrelated incomplete feature', async () => {
  const other = 'qa/features/unrelated.yaml';
  const { cwd, init, commit, env } = await workspace({
    [other]: JSON.stringify({ featureId: 'FEAT-other', title: '' }),
  });
  init();
  commit();
  await rm(join(cwd, other));
  const result = await review(cwd, env);
  expect(result.watch).toMatchObject({ ok: true, baseline: { previousPaths: ['src/**'] } });
  issued(result);
});

test.each(['HEAD', 'objects', 'refs'])('keeps a non-repository missing %s on raw bytes', async missing => {
  const { cwd, root, env } = await workspace();
  for (const dir of [cwd, root]) {
    for (const name of ['HEAD', 'objects', 'refs']) {
      if (name !== missing) await put(dir, { [name === 'HEAD' ? name : name + '/sample']: 'ordinary' });
    }
    const result = await review(cwd, env);
    expect(result.watch).toMatchObject({ ok: true, baseline: { method: 'raw' } });
    issued(result);
  }
});

test('a sibling symlink pointing to the workspace is not its old tree', async () => {
  const { cwd, env, root, git } = await workspace({
    [featurePath]: feature(['src/a.ts']), 'src/a.ts': 'before',
  }, 'app');
  git('init', '-q', '--template=', root);
  git('-C', root, 'config', 'core.symlinks', 'true');
  await symlink('app', join(root, 'shortcut'), 'dir');
  git('-C', root, 'add', '--all');
  git('-C', root, 'commit', '-qm', 'initial');
  expect(git('-C', root, 'ls-tree', 'HEAD', '--', 'shortcut').toString()).toMatch(/^120000 blob /);
  await put(cwd, { [featurePath]: feature(['src/b.ts']) });
  const result = await review(cwd, env);
  expect(result.watch).toMatchObject({ ok: true, baseline: { previousPaths: ['src/a.ts'] }, matches: ['src/a.ts'] });
  await put(cwd, { 'src/a.ts': 'after' });
  expect(issued(await review(cwd, env))).not.toBe(issued(result));
});

test('excludes ignored untracked code only under Git', async () => {
  const { cwd, env, git, init } = await workspace({
    'src/tracked.ts': 'tracked', 'src/ignored.ts': 'ignored', 'src/new.ts': 'new',
    '.gitignore': 'src/ignored.ts\nsrc/tracked.ts\nsrc/lib/\n', 'src/lib/cache.ts': 'cache',
  });
  expect((await review(cwd, env)).watch).toMatchObject({ matches: ['src/ignored.ts', 'src/lib/cache.ts', 'src/new.ts', 'src/tracked.ts'] });
  init();
  git('add', '-f', '--', 'src/tracked.ts');
  await openAs(cwd, 'src/lib/ignored-link', 'qa');
  const result = await review(cwd, env);
  expect(result.watch).toMatchObject({ matches: ['src/new.ts', 'src/tracked.ts'] });
  await put(cwd, { 'src/ignored.ts': 'other', 'src/lib/cache.ts': 'edit' });
  expect(issued(await review(cwd, env))).toBe(issued(result));
  await put(cwd, { 'src/tracked.ts': 'changed' });
  expect(issued(await review(cwd, env))).not.toBe(issued(result));
});

test('refuses a nested repository and an unpopulated gitlink only in scope', async () => {
  const { cwd, env, git, init } = await workspace({ 'src/vendor/lib.ts': 'child' });
  init();
  git('init', '-q', '--template=', 'src/vendor');
  git('-C', 'src/vendor', 'add', '.');
  git('-C', 'src/vendor', 'commit', '-qm', 'child');
  expect((await review(cwd, env)).watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  git('add', '--no-warn-embedded-repo', '--', 'src/vendor');
  await rm(join(cwd, 'src/vendor'), { recursive: true });
  expect((await review(cwd, env)).watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  await put(cwd, { [featurePath]: feature(['app/**']) });
  issued(await review(cwd, env));
});

test('only skips a nonmatching link if its target is a regular file', async () => {
  const { cwd, env } = await workspace({ [featurePath]: feature(['src/**/*.ts']), 'src/a.ts': 'code', 'notes.md': 'note' });
  await symlink(join(cwd, 'notes.md'), join(cwd, 'src/unrelated.md'), 'file');
  const result = await review(cwd, env);
  expect(result.watch).toMatchObject({ ok: true, matches: ['src/a.ts'] });
  await rm(join(cwd, 'notes.md'));
  expect((await review(cwd, env)).watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
});

test('only excludes a reserved directory and never opens unrelated directories', async () => {
  const { cwd, env } = await workspace({
    [featurePath]: feature(['src/**', '.veridia/**']), 'src/a.ts': 'source', 'docs/note': 'note',
  });
  await symlink(join(cwd, 'missing'), join(cwd, '.veridia'), 'file');
  const kind = nodeFileOps.kind;
  const lookup = vi.spyOn(nodeFileOps, 'kind').mockImplementation(async path => {
    if (path === join(cwd, 'docs')) throw new Error('access denied');
    return kind(path);
  });
  onTestFinished(() => { lookup.mockRestore(); });
  expect((await review(cwd, env)).watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  await put(cwd, { [featurePath]: feature(['src/**']) });
  expect((await review(cwd, env)).watch).toMatchObject({ ok: true, matches: ['src/a.ts'] });
});

test('does not block a review on an unreadable file needed only to compare a saved baseline', async () => {
  const paths = ['src/a.ts'];
  const previous = watched(paths);
  const environment = { kind: 'git', source: 'HEAD', previousPaths: ['src/legacy/**'] } as const;
  const prior = approval({ ...previous, watch: { ...previous.watch, environment } }, 'gate1+2', 1);
  const { cwd, env, init } = await workspace({
    [featurePath]: feature(paths), ['qa/decisions/' + prior.id + '.yaml']: JSON.stringify(prior),
    'src/a.ts': 'a', 'src/legacy/keep': '', 'other/file.ts': 'other',
  });
  init();
  await openAs(cwd, 'src/legacy/link', 'other');
  const reviewable = await review(cwd, env);
  expect(reviewable.previous?.gate2?.monitoring?.comparison).toBe('unknown');
  expect(reviewable.watch).toMatchObject({ ok: true, matches: paths });
  issued(reviewable);
});

test.each([true, false])('compares the saved scope even when the new scope is unknown (saved empty %s)', async empty => {
  const input = watched(['src/a.ts']);
  const old = { ...approval(input, 'gate1+2', 0), baseline: { commit: 'abc123' } };
  const current = approval({ ...input, watch: { ...input.watch, files: empty ? [] : input.watch.files } }, 'gate1+2', 1);
  const { cwd, env } = await workspace({
    [featurePath]: feature(['src/a.ts']), 'src/a.ts': 'a',
    'qa/decisions/GATE12-0.yaml': JSON.stringify(old), 'qa/decisions/GATE12-1.yaml': JSON.stringify(current),
  });
  const request = await readReviewInput(await openArtifactReader(cwd), { cwd, env, featureId: plan.featureId, gate: 'gate1+2' });
  expect(request.snapshot?.watch.files).toBe('unavailable');
  const result = calculateReview(request, now);
  expect(result.watch).toStrictEqual({ ok: false, reason: 'paths_unknown' });
  expect(result.previous?.gate2?.monitoring?.comparison).toBe(empty ? 'drift' : 'match');
  expect(result.previous?.gate2?.issues).not.toContainEqual({ code: 'code_unavailable' });
  expect(result).not.toHaveProperty('reviewHash');
  await rm(join(cwd, 'src/a.ts'));
  const deleted = await review(cwd, env);
  expect(deleted.previous?.gate2?.monitoring?.comparison).toBe(empty ? 'match' : 'drift');
});

test.each(['src/private/', 'src/private/sub/'])('applies %s before inspecting a nested repository', async ignore => {
  const { cwd, env, init, git } = await workspace({ '.gitignore': ignore + '\n', 'src/private/sub/index.ts': 'child' });
  init();
  git('init', '-q', '--template=', 'src/private/sub');
  const skipped = await review(cwd, env);
  expect(skipped.watch).toMatchObject({ ok: true, matches: [] });
  issued(skipped);
  await rm(join(cwd, 'src/private/sub/.git'), { recursive: true });
  git('add', '-f', '--', 'src/private/sub/index.ts');
  expect(git('ls-files', '--', 'src').toString()).toBe('src/private/sub/index.ts\n');
  git('init', '-q', '--template=', 'src/private/sub');
  expect((await review(cwd, env)).watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
});

test.each(['directory', 'broken'])('excludes ignored untracked %s links before checking the target', async target => {
  const { cwd, env, init } = await workspace({
    [featurePath]: feature(['src/**/*.ts']), 'src/a.ts': 'a', 'lib/b.ts': 'b', '.gitignore': 'src/link\n',
  });
  init();
  await openAs(cwd, 'src/link', 'lib');
  if (target === 'broken') await rm(join(cwd, 'lib'), { recursive: true });
  const ignored = await review(cwd, env);
  expect(ignored.watch).toMatchObject({ ok: true, matches: ['src/a.ts'] });
  issued(ignored);
  await put(cwd, { '.gitignore': '' });
  expect((await review(cwd, env)).watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
});

test('a matching symlink to a regular file cannot be fingerprinted as the target contents', async () => {
  const { cwd, env } = await workspace({ [featurePath]: feature(['src/*.ts']), 'src/note.md': 'note' });
  await symlink(join(cwd, 'src/note.md'), join(cwd, 'src/linked.ts'), 'file');
  const result = await review(cwd, env);
  expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  expect(result).not.toHaveProperty('reviewHash');
});

test('keeps a verifiable previous snapshot when a newly watched link blocks approval', async () => {
  const previous = watched(['src/a.ts']);
  const prior = approval(previous, 'gate1+2', 1);
  const { cwd, env } = await workspace({
    [featurePath]: feature(['src/new.ts']), ['qa/decisions/' + prior.id + '.yaml']: JSON.stringify(prior),
    'src/a.ts': 'a', 'other/hidden.ts': 'b',
  });
  await openAs(cwd, 'src/new.ts', 'other');
  const result = await review(cwd, env);
  expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  expect(result.previous?.gate2?.monitoring?.comparison).toBe('match');
  expect(result).not.toHaveProperty('reviewHash');
});

test('uses the same code observation for a covered prior range', async () => {
  const previous = watched(['src/a.ts']);
  const prior = approval(previous, 'gate1+2', 1);
  const { cwd, env } = await workspace({
    [featurePath]: previous.feature.bytes, ['qa/decisions/' + prior.id + '.yaml']: JSON.stringify(prior),
    'src/a.ts': 'a',
  });
  const input = await readReviewInput(await openArtifactReader(cwd), { cwd, env, gate: 'gate1+2', featureId: plan.featureId });
  if (!input.snapshot) expect.fail('missing review snapshot');
  expect(input.previousWatch).toBeUndefined();
  const result = calculateReview(input, now);
  expect(result.previous?.gate2?.monitoring?.comparison).toBe('match');
  issued(result);
});

test('matches broad globs outside reserved roots and blocks an omitted similarly named tracked source', async () => {
  const paths = ['**/*', '.git/**', '.veridia/**'];
  const { cwd, env, git, init, commit } = await workspace({
    [featurePath]: feature(paths), 'testqa/run.ts': 'a', 'qabase/b.ts': 'b',
    'qa/generated/proof.json': 'generated', '.veridia/index.sqlite': 'cache',
  });
  init();
  commit();
  git('sparse-checkout', 'set', '--no-cone', '/qa/project.yaml', '/qa/features/', '/testqa/', '/qabase/');
  const complete = await review(cwd, env);
  expect(complete.watch).toMatchObject({ ok: true, matches: ['qabase/b.ts', 'testqa/run.ts'] });
  issued(complete);
  git('sparse-checkout', 'set', '--no-cone', '/qa/project.yaml', '/qa/features/', '/qabase/');
  expect((await review(cwd, env)).watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
});

test('watches a regular file named .veridia in Git and outside Git', async () => {
  const { cwd, env, init, commit } = await workspace({ [featurePath]: feature(['.veridia']), '.veridia': 'one' });
  for (const tracked of [false, true]) {
    if (tracked) { init(); commit(); }
    const before = await review(cwd, env);
    expect(before.watch).toMatchObject({ ok: true, matches: ['.veridia'] });
    await put(cwd, { '.veridia': tracked ? 'three' : 'two' });
    expect(issued(await review(cwd, env))).not.toBe(issued(before));
  }
});

test('starts with an empty old scope when HEAD has a regular qa file', async () => {
  const { cwd, env, init, commit } = await workspace({ 'src/a.ts': 'a' });
  await rename(join(cwd, 'qa'), join(cwd, 'saved'));
  await put(cwd, { qa: 'old' });
  init();
  commit();
  await rm(join(cwd, 'qa'));
  await rename(join(cwd, 'saved'), join(cwd, 'qa'));
  const result = await review(cwd, env);
  expect(result.watch).toMatchObject({ ok: true, matches: ['src/a.ts'], baseline: { previousPaths: [] } });
  issued(result);
});
