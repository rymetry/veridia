import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile, rename, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { calculateReview, openArtifactReader, readReviewInput, reviewWatchPaths, type Environment } from '../src/index.ts';
import { nodeFileOps } from '../src/file-ops.ts';
import * as fileOps from '../src/file-ops.ts';
import { approval, watched } from './gate-approval-fixtures.ts';
import { featureText, now, plan, project } from './gate-fixtures.ts';
import { gitEnvironment, openAs } from './git.ts';
import { emptyWorkspace, everything, put, type Files } from './workspace.ts';

const featurePath = 'qa/features/order.yaml';
const oldFeaturePath = 'qa/features/old-order.yaml';

function feature(paths: readonly string[], featureId = plan.featureId): string {
  return JSON.stringify({ ...JSON.parse(featureText), featureId, watchPaths: paths });
}

async function workspace(files: Files = {}, path = 'workspace') {
  const root = await emptyWorkspace();
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  const cwd = join(root, path);
  await put(cwd, { 'qa/project.yaml': JSON.stringify(project), [featurePath]: featureText, ...files });
  const env = {
    ...gitEnvironment(root),
    GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(root, 'empty-config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: join(root, 'empty-config'),
  };
  function git(...args: string[]): Buffer {
    return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd, env });
  }
  function init() {
    git('init', '-q', '--template=');
    git('config', 'core.autocrlf', 'false');
  }
  function commit() {
    git('add', '--all');
    git('commit', '-qm', 'test fixture');
  }
  return { cwd, root, env, git, init, commit };
}

async function review(cwd: string, env: Environment) {
  const input = await readReviewInput(await openArtifactReader(cwd), { cwd, env, featureId: plan.featureId, gate: 'gate1+2' });
  return calculateReview(input, now);
}

function issued(result: Awaited<ReturnType<typeof review>>) {
  expect(result).toHaveProperty('reviewHash');
  expect(result.reviewHash).toMatch(/^[0-9a-f]{64}$/);
  return result.reviewHash;
}

test('binds raw line endings and the Git comparison method before the first commit', async () => {
  const code = 'src/a.ts';
  const lf = 'register();\n';
  const crlf = 'register();\r\n';
  const { cwd, env, git, init } = await workspace({ [code]: lf });
  const rawLf = await review(cwd, env);
  expect(rawLf.watch).toMatchObject({ ok: true, matches: [code], baseline: { method: 'raw', previousPaths: [] } });
  await put(cwd, { [code]: crlf });
  const rawCrlf = await review(cwd, env);
  expect(issued(rawCrlf)).not.toBe(issued(rawLf));

  init();
  git('config', 'core.autocrlf', 'true');
  const gitCrlf = await review(cwd, env);
  await put(cwd, { [code]: lf });
  const gitLf = await review(cwd, env);
  expect(gitLf.watch).toMatchObject({ ok: true, matches: [code], baseline: { method: 'git', previousPaths: [] } });
  expect(gitCrlf.watch).toStrictEqual(gitLf.watch);
  expect(issued(gitCrlf)).toBe(issued(gitLf));
  expect(issued(gitLf)).not.toBe(issued(rawLf));
});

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

test('matches Git blob bytes using working tree content and leaves the index and objects intact', async () => {
  const binary = 'src/binary.bin';
  const literal = 'src/literal.ts';
  const normal = 'src/normal.ts';
  const auto = 'src/old-crlf.ts';
  const binaryCrlf = Buffer.of(0, 65, 13, 10);
  const { cwd, env, git, init, commit } = await workspace({
    '.gitattributes': `${auto} -text\n${literal} -text\n`,
    [binary]: binaryCrlf,
    [literal]: 'literal\r\n',
    [normal]: 'normal\n',
    [auto]: 'old\r\n',
  });
  init();
  commit();
  git('config', 'core.autocrlf', 'true');
  await put(cwd, { '.gitattributes': `${auto} text=auto\n${literal} -text\n`, [normal]: 'staged\r\n' });
  git('add', normal);
  await put(cwd, { [normal]: 'normal\r\n' });

  const baseline = git('show', `HEAD:${auto}`);
  expect(baseline).toStrictEqual(Buffer.from('old\r\n'));
  expect(git('show', `:${normal}`)).toStrictEqual(Buffer.from('staged\n'));
  const expected = reviewWatchPaths({
    environment: { kind: 'git', source: 'HEAD', previousPaths: plan.watchPaths },
    files: [binary, literal, normal, auto].map(path => ({ path, bytes: git('show', `HEAD:${path}`) })),
  }, plan.watchPaths);
  const gitDir = join(cwd, '.git');
  const index = await readFile(join(gitDir, 'index'));
  const objects = await everything(join(gitDir, 'objects'));
  const original = await review(cwd, env);
  expect(original.watch).toStrictEqual(expected);
  expect(await readFile(join(gitDir, 'index'))).toStrictEqual(index);
  expect(await everything(join(gitDir, 'objects'))).toStrictEqual(objects);

  await put(cwd, { [literal]: 'literal\n' });
  expect(issued(await review(cwd, env))).not.toBe(issued(original));
  await put(cwd, { [literal]: 'literal\r\n', [binary]: Buffer.of(0, 65, 10) });
  expect(issued(await review(cwd, env))).not.toBe(issued(original));
});

test.each(['working-tree-encoding=VERIDIA-UNKNOWN', 'working-tree-encoding=unset', 'filter=fixture-clean', 'filter=unset'])('rejects a matched file with %s before issuing a review hash', async attribute => {
  const { cwd, env, git, init } = await workspace({
    [featurePath]: feature(['src/a.ts']),
    '.gitattributes': `src/a.ts ${attribute}\n`,
  });
  init();
  const marker = join(cwd, 'filter-ran');
  for (const driver of ['fixture-clean', 'unset']) git('config', `filter.${driver}.clean`, 'cat > filter-ran');

  const empty = await review(cwd, env);
  expect(empty.watch).toMatchObject({ ok: true, matches: [] });
  issued(empty);
  await put(cwd, { 'src/a.ts': 'test filter input\n' });
  const result = await review(cwd, env);
  expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  expect(result.reviewHash).toBeUndefined();
  await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  if (attribute.startsWith('filter=')) {
    git('hash-object', '--path=src/a.ts', 'src/a.ts');
    expect(await readFile(marker, 'utf8')).toBe('test filter input\n');
  }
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

test('preserves old patterns across case-only changes in the workspace', async () => {
  const { cwd, env, git, root } = await workspace({
    [featurePath]: feature(['src/*.ts']), 'src/b.ts': 'before',
  }, 'repo/App');
  const repo = join(root, 'repo');
  git('init', '-q', '--template=', repo);
  git('-C', repo, 'config', 'core.ignorecase', 'true');
  git('-C', repo, 'add', '--all');
  git('-C', repo, 'commit', '-qm', 'initial');
  const app = join(repo, 'app');
  await rename(cwd, join(repo, 'moved'));
  await rename(join(repo, 'moved'), app);
  await put(app, { [featurePath]: feature(['src/a.ts']) });
  const before = await review(app, env);
  expect(before.watch).toMatchObject({ ok: true, baseline: { previousPaths: ['src/*.ts'] }, matches: ['src/b.ts'] });
  await put(app, { 'src/b.ts': 'after' });
  expect(issued(await review(app, env))).not.toBe(issued(before));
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

test.each(['sparse', 'missing'])('honors stored attributes when the attributes file is %s', async kind => {
  const code = 'src/a.ts';
  const { cwd, env, git, init, commit } = await workspace({
    '.gitattributes': 'src/a.ts -text\n', [code]: 'first\n',
  });
  init();
  commit();
  git('config', 'core.autocrlf', 'true');
  if (kind === 'sparse') git('sparse-checkout', 'set', '--no-cone', '/src/', '/qa/');
  else await rm(join(cwd, '.gitattributes'));
  await expect(readFile(join(cwd, '.gitattributes'))).rejects.toMatchObject({ code: 'ENOENT' });
  const hashes = new Set<string | undefined>();
  for (const bytes of ['new\r\n', 'new\n']) {
    await put(cwd, { [code]: bytes });
    const result = await review(cwd, env);
    hashes.add(issued(result));
    git('add', '--', code);
    const files = [{ path: code, bytes: git('show', ':' + code) }];
    expect(files[0]!.bytes).toStrictEqual(Buffer.from(bytes));
    expect(result.watch).toStrictEqual(reviewWatchPaths({
      environment: { kind: 'git', source: 'HEAD', previousPaths: plan.watchPaths }, files,
    }, plan.watchPaths));
  }
  expect(hashes.size).toBe(2);
});

test('refuses inconsistent attribute sources without executing a hidden filter', async () => {
  const { cwd, env, git, init, commit } = await workspace({
    '.gitattributes': 'src/a.ts filter=hidden\n', 'src/a.ts': 'first\n',
  });
  init();
  commit();
  await put(cwd, { '.gitattributes': 'src/a.ts -text\n' });
  git('add', '--', '.gitattributes');
  await rm(join(cwd, '.gitattributes'));
  git('config', 'filter.hidden.clean', 'cat > filter-ran');
  const result = await review(cwd, env);
  await expect(readFile(join(cwd, 'filter-ran'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  expect(result).not.toHaveProperty('reviewHash');
});

test('allows disabled filters and encodings without dropping path-specific conversion', async () => {
  const path = 'src/a.ts';
  const { cwd, env, git, init } = await workspace({
    '.gitattributes': '*.ts filter=unused\nsrc/*.ts -filter -working-tree-encoding text\n',
    [path]: 'x\r\n',
  });
  init();
  git('config', 'filter.unused.clean', 'cat > filter-ran');
  const result = await review(cwd, env);
  const expected = reviewWatchPaths({
    environment: { kind: 'unborn' }, files: [{ path, bytes: Buffer.from('x\n') }],
  }, plan.watchPaths);
  expect(result.watch).toStrictEqual(expected);
  issued(result);
  await expect(readFile(join(cwd, 'filter-ran'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('matches Git line endings when an ignored case change hides the index entry from ordinary pathspecs', async () => {
  const { cwd, env, root, git } = await workspace({
    [featurePath]: feature(['src/*.ts']), 'src/b.ts': 'b\r\n',
  }, 'repo/App');
  const repo = join(root, 'repo');
  git('init', '-q', '--template=', repo);
  git('-C', repo, 'config', 'core.ignorecase', 'true');
  git('-C', repo, 'config', 'core.autocrlf', 'false');
  git('-C', repo, 'add', '--all');
  git('-C', repo, 'commit', '-qm', 'initial');
  git('-C', repo, 'config', 'core.autocrlf', 'true');
  const app = join(repo, 'app');
  await rename(cwd, join(repo, 'moved'));
  await rename(join(repo, 'moved'), app);
  await put(app, { [featurePath]: feature(['src/a.ts']), 'src/b.ts': 'edit\r\n' });
  const crlf = await review(app, env);
  await put(app, { 'src/b.ts': 'edit\n' });
  const lf = await review(app, env);
  expect(issued(crlf)).not.toBe(issued(lf));
  await put(app, { 'src/b.ts': 'edit\r\n' });
  // 大小文字を区別する FS では Git が追跡名を直接開けるように戻して保存する。
  if (!existsSync(cwd)) await rename(app, cwd);
  git('-C', repo, 'add', '-A');
  expect(git('-C', repo, 'show', ':App/src/b.ts')).toStrictEqual(Buffer.from('edit\r\n'));
  expect(crlf.watch).toStrictEqual(reviewWatchPaths({
    environment: { kind: 'git', source: 'HEAD', previousPaths: ['src/*.ts'] },
    files: [{ path: 'src/b.ts', bytes: git('-C', repo, 'show', ':App/src/b.ts') }],
  }, ['src/a.ts']));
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

test.each(['src/a.ts', 'qa/questions/Q-open.yaml', 'qa/decisions/GATE1-past.yaml'])(
  'refuses a sparse checkout that omits %s', async missing => {
    const { cwd, env, git, init, commit } = await workspace({ [missing]: 'hidden' });
    init();
    commit();
    git('sparse-checkout', 'set', '--no-cone', '/qa/project.yaml', '/qa/features/');
    await expect(readFile(join(cwd, missing))).rejects.toMatchObject({ code: 'ENOENT' });
    const result = await review(cwd, env);
    expect(result).not.toHaveProperty('reviewHash');
    const reader = await openArtifactReader(cwd);
    const input = await readReviewInput(reader, { cwd, env, featureId: plan.featureId, gate: 'gate1' });
    const planning = calculateReview(input, now);
    if (missing.startsWith('qa/')) {
      expect(result.diagnostics).toMatchObject([{ path: missing }]);
      expect(planning.diagnostics).toMatchObject([{ path: missing }]);
      expect(planning).not.toHaveProperty('reviewHash');
    } else {
      expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
      issued(planning);
    }
  },
);

test('does not confuse missing assume-unchanged files with ordinary deletions', async () => {
  const code = 'src/a.ts';
  const { cwd, env, git, init, commit } = await workspace({ [code]: 'present' });
  init();
  commit();
  git('update-index', '--assume-unchanged', '--', code);
  issued(await review(cwd, env));
  await rm(join(cwd, code));
  expect((await review(cwd, env)).watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  git('update-index', '--no-assume-unchanged', '--', code);
  expect((await review(cwd, env)).watch).toMatchObject({ ok: true, matches: [] });
});

test('does not diagnose an unmanaged descendant as an unexpanded source', async () => {
  const path = 'qa/features/sub/a.yaml';
  const { cwd, env, git, init, commit } = await workspace({ [path]: 'unmanaged' });
  init();
  commit();
  git('update-index', '--assume-unchanged', '--', path);
  const input = await readReviewInput(await openArtifactReader(cwd), { cwd, env, gate: 'gate1', featureId: plan.featureId });
  expect(input.diagnostics).toMatchObject([{ code: 'unexpected_file', path: 'qa/features/sub' }]);
});

test('allows sparse indices with all watched code and source files expanded', async () => {
  const { cwd, env, git, init, commit } = await workspace({ 'src/a.ts': 'code', 'docs/readme': 'unrelated' });
  init();
  commit();
  git('sparse-checkout', 'init', '--cone', '--sparse-index');
  git('sparse-checkout', 'set', 'qa', 'src');
  expect(git('ls-files', '--sparse', '--', 'docs').toString()).toBe('docs/\n');
  const index = await readFile(join(cwd, '.git/index'));
  const input = await readReviewInput(await openArtifactReader(cwd), { cwd, env, gate: 'gate1', featureId: plan.featureId });
  expect(input.diagnostics).toStrictEqual([]);
  issued(calculateReview(input, now));
  const result = await review(cwd, env);
  expect(result.watch).toMatchObject({ ok: true, matches: ['src/a.ts'] });
  issued(result);
  expect(await readFile(join(cwd, '.git/index'))).toStrictEqual(index);
  git('sparse-checkout', 'set', 'qa');
  expect((await review(cwd, env)).watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
});

test.each(['src/a.ts', featurePath, 'docs/unrelated'])('limits rejection of a real merge conflict to its scope (%s)', async path => {
  const { cwd, env, git, init, commit } = await workspace({ [path]: path === featurePath ? featureText : 'base\n' });
  init();
  commit();
  git('checkout', '-qb', 'one');
  await put(cwd, { [path]: 'one\n' });
  commit();
  git('checkout', '-qb', 'two', 'HEAD^');
  await put(cwd, { [path]: path === featurePath ? featureText + '\n' : 'two\n' });
  commit();
  expect(() => git('merge', '--no-edit', 'one')).toThrow();
  expect(git('ls-files', '--unmerged', '-z').toString().split('\0').slice(0, -1)
    .map(row => row.slice(row.lastIndexOf(' ') + 1))).toStrictEqual(['1\t' + path, '2\t' + path, '3\t' + path]);
  if (path === featurePath) await put(cwd, { [path]: featureText });
  const index = await readFile(join(cwd, '.git/index'));
  const result = await review(cwd, env);
  const input = await readReviewInput(await openArtifactReader(cwd), { cwd, env, gate: 'gate1', featureId: plan.featureId });
  const planning = calculateReview(input, now);
  if (path === featurePath) {
    for (const gate of [planning, result]) {
      expect(gate.diagnostics).toStrictEqual([{
        code: 'unexpected_file', path, pointer: '', line: null, message: 'Git の競合が未解決です',
      }]);
      expect(gate).not.toHaveProperty('reviewHash');
    }
  } else {
    issued(planning);
    if (path === 'src/a.ts') {
      expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
      expect(result).not.toHaveProperty('reviewHash');
    } else issued(result);
  }
  expect(await readFile(join(cwd, '.git/index'))).toStrictEqual(index);
});

test('uses the Git spelling and attributes of a decomposed name without folding distinct files', async () => {
  const composed = 'src/café.ts';
  const decomposed = composed.normalize('NFD');
  const { cwd, env, git, init, commit } = await workspace({
    [decomposed]: 'one\r\n', '.gitattributes': composed + ' -text\n',
  });
  const aliases = existsSync(join(cwd, composed));
  const paths = aliases ? [composed] : [decomposed, composed];
  if (!aliases) await put(cwd, { [composed]: 'other\n' });
  await put(cwd, { [featurePath]: feature(paths) });
  init();
  git('config', 'core.precomposeUnicode', String(aliases));
  commit();
  expect(await readdir(join(cwd, 'src'))).toContain('cafe\u0301.ts');
  expect(git('ls-files', '-z', '--', 'src').toString()).toBe(paths.join('\0') + '\0');
  const expected = reviewWatchPaths({
    environment: { kind: 'git', source: 'HEAD', previousPaths: paths },
    files: paths.map(path => ({ path, bytes: git('show', 'HEAD:' + path) })),
  }, paths);
  const before = await review(cwd, env);
  expect(before.watch).toStrictEqual(expected);
  await put(cwd, { [decomposed]: 'two\r\n' });
  expect(issued(await review(cwd, env))).not.toBe(issued(before));
});

test('keeps Git’s spelling of a compatibility ideograph before and after staging', async () => {
  const path = 'src/\ufa19.ts';
  const { cwd, env, git, init } = await workspace({ [featurePath]: feature([path]), [path]: 'one' });
  init();
  git('config', 'core.precomposeUnicode', 'true');
  expect(git('ls-files', '--others', '-z', '--', 'src').toString()).toBe(path + '\0');
  const before = await review(cwd, env);
  expect(before.watch).toMatchObject({ matches: [path] });
  await put(cwd, { [path]: 'two' });
  const after = await review(cwd, env);
  expect(issued(after)).not.toBe(issued(before));
  git('add', '--', path);
  expect(git('ls-files', '-z', '--', 'src').toString()).toBe(path + '\0');
  expect((await review(cwd, env)).watch).toStrictEqual(after.watch);
});

test.each(['src/ö.ts', 'src/Ö.ts', 'src/*.ts'])('checks both Git names of an aliased file for %s', async pattern => {
  const path = 'src/ö.ts';
  const { cwd, env, git, init, commit } = await workspace({ [featurePath]: feature([pattern]), 'src/Ö.ts': 'one' });
  init();
  git('config', 'core.ignorecase', 'true');
  commit();
  await rename(join(cwd, 'src/Ö.ts'), join(cwd, 'src/tmp'));
  await rename(join(cwd, 'src/tmp'), join(cwd, path));
  expect(git('ls-files', '--others', '-z', '--', 'src').toString()).toBe(path + '\0');
  const alias = existsSync(join(cwd, 'src/Ö.ts'));
  if (pattern === 'src/*.ts') await put(cwd, { '.gitignore': path + '\n' });
  const ambiguous = await review(cwd, env);
  if (alias) {
    expect(ambiguous.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
    expect(ambiguous).not.toHaveProperty('reviewHash');
  } else {
    expect(ambiguous.watch).toMatchObject({ matches: pattern === path ? [path] : [] });
    issued(ambiguous);
  }
  git('rm', '--cached', '--', 'src/Ö.ts');
  git('add', '-f', '--', path);
  await put(cwd, { [featurePath]: feature([path]) });
  const before = await review(cwd, env);
  expect(before.watch).toMatchObject({ matches: [path] });
  await put(cwd, { [path]: 'edited' });
  expect(issued(await review(cwd, env))).not.toBe(issued(before));
});

test('an alias outside the watched paths does not block a review or mask a nested qa directory', async () => {
  const { cwd, env, git, init, commit } = await workspace({
    [featurePath]: feature(['src/qa/**', 'src/.veridia/**']),
    'src/Ö.ts': 'one', 'src/qa/a.ts': 'code', 'src/.veridia/b.ts': 'more',
  });
  init();
  git('config', 'core.ignorecase', 'true');
  await symlink(join(cwd, 'src/qa/a.ts'), join(cwd, 'src/qa/notes.md'), 'file');
  await put(cwd, { [featurePath]: feature(['src/qa/*.ts', 'src/.veridia/**']) });
  commit();
  await rename(join(cwd, 'src/Ö.ts'), join(cwd, 'src/tmp'));
  await rename(join(cwd, 'src/tmp'), join(cwd, 'src/ö.ts'));
  const result = await review(cwd, env);
  expect(result.watch).toMatchObject({ matches: ['src/.veridia/b.ts', 'src/qa/a.ts'] });
  issued(result);
});

test('does not mistake an aliased regular file for a directory under a recursive glob', async () => {
  const { cwd, env, git, init, commit } = await workspace({
    [featurePath]: feature(['src/**/*.ts']), 'src/a.ts': 'code', 'src/Ö.md': 'notes',
  });
  init();
  git('config', 'core.ignorecase', 'true');
  commit();
  const before = await review(cwd, env);
  await rename(join(cwd, 'src/Ö.md'), join(cwd, 'tmp'));
  await rename(join(cwd, 'tmp'), join(cwd, 'src/ö.md'));
  const result = await review(cwd, env);
  expect(result.watch).toMatchObject({ ok: true, matches: ['src/a.ts'] });
  expect(issued(result)).toBe(issued(before));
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

test('checks directory aliases above a literal watched file on either side of a rename', async () => {
  const { cwd, env, git, init, commit } = await workspace({
    [featurePath]: feature(['lib/**']), 'Ö/f.ts': 'one',
  });
  init();
  git('config', 'core.ignorecase', 'true');
  commit();
  await rename(join(cwd, 'Ö'), join(cwd, 'tmp'));
  await rename(join(cwd, 'tmp'), join(cwd, 'ö'));
  const alias = existsSync(join(cwd, 'Ö'));
  for (const path of ['Ö/f.ts', 'ö/f.ts']) {
    await put(cwd, { [featurePath]: feature([path]) });
    const result = await review(cwd, env);
    if (alias) {
      expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
      expect(result).not.toHaveProperty('reviewHash');
    } else {
      expect(result.watch).toMatchObject({ matches: path === 'ö/f.ts' ? [path] : [] });
      issued(result);
    }
  }
});

test('does not lose the old scope across an aliased workspace rename', async () => {
  const { cwd, env, git, root } = await workspace({
    [featurePath]: feature(['src/old.ts']), 'src/old.ts': 'before',
  }, 'repo/Ö/app');
  const repo = join(root, 'repo');
  git('init', '-q', '--template=', repo);
  const parent = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=test',
    '-c', 'user.email=test@example.invalid', ...args], { env });
  parent('config', 'core.ignorecase', 'true');
  parent('add', '--all');
  parent('commit', '-qm', 'initial');
  await rename(join(repo, 'Ö'), join(repo, 'tmp'));
  await rename(join(repo, 'tmp'), join(repo, 'ö'));
  const app = join(repo, 'ö/app');
  const alias = existsSync(cwd);
  await put(app, { [featurePath]: feature(['src/new.ts']) });
  const unresolved = await review(app, env);
  if (alias) {
    expect(unresolved).not.toHaveProperty('reviewHash');
    expect(unresolved.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  } else {
    expect(unresolved.watch).toMatchObject({ ok: true, matches: [] });
    issued(unresolved);
  }
  parent('rm', '-r', '--cached', '--', 'Ö');
  parent('add', '--', 'ö');
  const staged = await review(app, env);
  const old = alias ? ['src/old.ts'] : [];
  expect(staged.watch).toMatchObject({ ok: true, baseline: { previousPaths: old }, matches: old });
  await put(app, { 'src/old.ts': 'changed' });
  expect(issued(await review(app, env)) !== issued(staged)).toBe(alias);
});

test('matches a case-only rename against the tracked name before applying a literal glob', async () => {
  const path = 'src/order.ts';
  const { cwd, env, git, init, commit } = await workspace({ [featurePath]: feature([path]), [path]: 'old' });
  init();
  git('config', 'core.ignorecase', 'true');
  commit();
  const before = await review(cwd, env);
  await rename(join(cwd, 'src'), join(cwd, 'moved'));
  await rename(join(cwd, 'moved'), join(cwd, 'Src'));
  await rename(join(cwd, 'Src/order.ts'), join(cwd, 'Src/temp'));
  await rename(join(cwd, 'Src/temp'), join(cwd, 'Src/Order.ts'));
  expect((await review(cwd, env)).watch).toStrictEqual(before.watch);
  await put(cwd, { 'Src/Order.ts': 'edited' });
  const changed = await review(cwd, env);
  expect(changed.watch).toMatchObject({ matches: [path] });
  expect(issued(changed)).not.toBe(issued(before));
});

test.each([1, 2])('compares a file replacing a directory with %i tracked descendants to Git add', async count => {
  const path = 'src/widget';
  const { cwd, env, git, init, commit } = await workspace();
  init();
  for (let i = 0; i < count; i++) await put(cwd, { [path + '/' + i]: 'prior\r\n' });
  commit();
  git('config', 'core.autocrlf', 'true');
  await rm(join(cwd, path), { recursive: true });
  await put(cwd, { [path]: 'new\r\n' });
  const result = await review(cwd, env);
  git('add', '-A', '--', path);
  const bytes = git('show', ':' + path);
  expect(bytes).toStrictEqual(Buffer.from('new\n'));
  expect(result.watch).toStrictEqual(reviewWatchPaths({
    environment: { kind: 'git', source: 'HEAD', previousPaths: plan.watchPaths }, files: [{ path, bytes }],
  }, plan.watchPaths));
  issued(result);
});

test('treats an ignored replacement of a tracked directory as an untracked file', async () => {
  const path = 'src/sub';
  const { cwd, env, git, init, commit } = await workspace({ 'src/sub/a.ts': 'tracked' });
  init();
  commit();
  await put(cwd, { '.gitignore': path + '\n' });
  expect((await review(cwd, env)).watch).toMatchObject({ matches: ['src/sub/a.ts'] });
  await rm(join(cwd, path), { recursive: true });
  await put(cwd, { [path]: 'replacement' });
  expect(git('status', '--porcelain', '-uall', '--', path).toString()).toBe(' D src/sub/a.ts\n');
  const ignored = await review(cwd, env);
  expect(ignored.watch).toMatchObject({ ok: true, matches: [] });
  await put(cwd, { [path]: 'ignored edit' });
  expect(issued(await review(cwd, env))).toBe(issued(ignored));
  await rm(join(cwd, '.gitignore'));
  expect((await review(cwd, env)).watch).toMatchObject({ ok: true, matches: [path] });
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

test('monitors a new directory that replaces a differently cased tracked file', async () => {
  const { cwd, env, git, init, commit } = await workspace({
    [featurePath]: feature(['lib/**']), 'src/ENTRY': 'old file',
  });
  init();
  git('config', 'core.ignorecase', 'true');
  commit();
  await rm(join(cwd, 'src/ENTRY'));
  await put(cwd, { [featurePath]: feature(['src/entry/*.ts']), 'src/entry/a.ts': 'new' });
  const result = await review(cwd, env);
  expect(result.watch).toMatchObject({ ok: true, matches: ['src/entry/a.ts'] });
  issued(result);
  await put(cwd, { [featurePath]: feature(['src/ENTRY/*.ts']), 'src/entry/.git/HEAD': 'nested' });
  expect((await review(cwd, env)).watch).toMatchObject({ ok: true, matches: [] });
});

test('keeps subdirectories of an independent case variant even if their basenames coincide', async () => {
  const { cwd, env } = await workspace({
    [featurePath]: feature(['.Veridia/qa/**']), '.Veridia/qa/lib.ts': 'source',
  });
  // 大小文字を区別しない環境でも、別々のルートの下に同名の子がある状態を再現する。
  const identity = fileOps.entryIdentity;
  const lookup = vi.spyOn(fileOps, 'entryIdentity').mockImplementation(async path =>
    path.endsWith('.veridia') ? undefined : identity(path));
  onTestFinished(() => { lookup.mockRestore(); });
  const before = await review(cwd, env);
  expect(before.watch).toMatchObject({ matches: ['.Veridia/qa/lib.ts'] });
  await put(cwd, { '.Veridia/qa/lib.ts': 'changed' });
  expect(issued(await review(cwd, env))).not.toBe(issued(before));
});

test('excludes aliases of managed roots but observes independent case variants', async () => {
  const paths = ['QA/**', '.Veridia/**', 'qa/**', '.veridia/**'];
  const { cwd, env, git, init, commit } = await workspace({
    [featurePath]: feature(paths), 'QA/lib.ts': 'a', '.Veridia/cache.ts': 'b', '.veridia/hidden.ts': 'ignored',
  });
  const aliases = existsSync(join(cwd, 'QA/project.yaml'));
  if (!aliases) await put(cwd, { 'QA/features/lib.ts': 'nested' });
  const matches = aliases ? [] : ['.Veridia/cache.ts', 'QA/features/lib.ts', 'QA/lib.ts'];
  expect((await review(cwd, env)).watch).toMatchObject({ ok: true, matches });
  init();
  commit();
  const before = await review(cwd, env);
  const expected = reviewWatchPaths({
    environment: { kind: 'git', source: 'HEAD', previousPaths: paths },
    files: matches.map(path => ({ path, bytes: git('show', 'HEAD:' + path) })),
  }, paths);
  expect(before.watch).toStrictEqual(expected);
  await put(cwd, aliases ? { 'QA/lib.ts': 'edited', '.Veridia/cache.ts': 'changed' } : { 'QA/features/lib.ts': 'edited' });
  const after = await review(cwd, env);
  expect(issued(after) === issued(before)).toBe(aliases);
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

test('keeps sparse metadata outside the selected QA and code scope out of a plan review', async () => {
  const { cwd, env, git, init, commit } = await workspace({
    'qa/defects/BUG-one.yaml': 'broken', 'qa/generated/ignored.yaml': 'broken',
    'qa/exploratory/unfinished.md': 'draft', 'lib/unused.ts': 'unrelated',
  });
  init();
  commit();
  git('sparse-checkout', 'set', '--no-cone', '/qa/project.yaml', '/qa/features/');
  const input = await readReviewInput(await openArtifactReader(cwd), { cwd, env, gate: 'gate1', featureId: plan.featureId });
  issued(calculateReview(input, now));
  const result = await review(cwd, env);
  expect(result.diagnostics).toStrictEqual([{
    code: 'unexpected_file', path: 'qa/exploratory/unfinished.md', pointer: '', line: null, message: 'Git の追跡対象が未展開です',
  }]);
  expect(result.watch).toMatchObject({ ok: true, matches: [] });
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

test('distinguishes an unexpanded project file from an ordinary missing project', async () => {
  const { cwd, env, git, init, commit } = await workspace();
  init();
  commit();
  git('sparse-checkout', 'set', '--no-cone', '/qa/features/');
  const result = await review(cwd, env);
  expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'unexpected_file', path: 'qa/project.yaml' }));
  expect(result).not.toHaveProperty('reviewHash');
});

test.each(['src/café.ts', 'src/cafe\u0301.ts', 'src/**'])('keeps raw index names separate from Git argument spelling for %s', async pattern => {
  const path = 'src/cafe\u0301.ts';
  const { cwd, env, init, git, commit } = await workspace({
    [featurePath]: feature([pattern]), [path]: 'one\r\n',
  });
  init();
  git('config', 'core.precomposeunicode', 'false');
  commit();
  git('config', 'core.precomposeunicode', 'true');
  await put(cwd, { '.gitattributes': '* text=auto\n' });
  expect(git('ls-files', '-z', '--', 'src').toString()).toBe(path + '\0');
  expect(git('ls-files', '--eol', '--', 'src').toString()).toMatch(/^i\/crlf/);
  const spelling = git('check-attr', '-z', 'text', '--', path).toString().split('\0')[0];
  const before = await review(cwd, env);
  await put(cwd, { [path]: 'two\r\n' });
  const after = await review(cwd, env);
  if (spelling !== path) {
    for (const result of [before, after]) {
      expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
      expect(result).not.toHaveProperty('reviewHash');
    }
  } else {
    const matches = pattern === path.normalize() ? [] : [path];
    expect(before.watch).toMatchObject({ ok: true, matches });
    expect(issued(before) === issued(after)).toBe(!matches.length);
  }
});

test('separates a decomposed workspace prefix from its tracked spelling without blocking plan review', async () => {
  const path = 'cafe\u0301';
  const { cwd, root, env, git } = await workspace({ 'src/a.ts': 'one' }, path + '/app');
  git('init', '-q', '--template=', root);
  git('-C', root, 'config', 'core.precomposeunicode', 'false');
  git('-C', root, 'add', '--all');
  git('-C', root, 'commit', '-qm', 'decomposed');
  git('-C', root, 'config', 'core.precomposeunicode', 'true');
  expect(git('-C', root, 'ls-files', '-z').toString()).toContain(path + '/app/src/a.ts\0');
  const spelling = git('rev-parse', '--show-prefix').toString().trim();
  const result = await review(cwd, env);
  if (spelling !== path + '/app/') {
    expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
    expect(result).not.toHaveProperty('reviewHash');
  } else {
    expect(result.watch).toMatchObject({ ok: true, matches: ['src/a.ts'] });
    issued(result);
  }
  const input = await readReviewInput(await openArtifactReader(cwd), { cwd, env, gate: 'gate1', featureId: plan.featureId });
  issued(calculateReview(input, now));
});

test.each([['160000', '100644'], ['100644', '160000']])('retains a conflicted gitlink in stages %s and %s', async (ours, theirs) => {
  const { cwd, env, git, init, commit } = await workspace({ [featurePath]: feature(['src/sub/**']) });
  init();
  commit();
  const entry = (mode: string, stage: number) => {
    const oid = git('rev-parse', mode === '160000' ? 'HEAD' : 'HEAD:' + featurePath).toString().trim();
    return mode + ' ' + oid + ' ' + stage + '\tsrc/sub\n';
  };
  execFileSync('git', ['update-index', '--index-info'], { cwd, env, input: entry(ours, 2) + entry(theirs, 3) });
  expect(git('ls-files', '-u').toString()).toBe(entry(ours, 2) + entry(theirs, 3));
  const result = await review(cwd, env);
  expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  expect(result).not.toHaveProperty('reviewHash');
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

test('checks raw tracked basenames below a parent with a composed Git spelling', async () => {
  const parent = 'src/café';
  const file = 'é.ts';
  const tracked = parent + '/' + file.normalize('NFD');
  const disk = tracked.normalize('NFD');
  const { cwd, env, init, git } = await workspace({ [featurePath]: feature([tracked.normalize()]), [disk]: 'real' });
  init();
  git('config', 'core.precomposeunicode', 'false');
  const oid = git('hash-object', '-w', '--', disk).toString().trim();
  git('update-index', '--add', '--cacheinfo', '100644,' + oid + ',' + tracked);
  git('config', 'core.precomposeunicode', 'true');
  const result = await review(cwd, env);
  if (git('check-attr', '-z', 'text', '--', disk).toString().startsWith(tracked.normalize() + '\0')) {
    expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
    expect(result).not.toHaveProperty('reviewHash');
  } else {
    expect(result.watch).toMatchObject({ ok: true, matches: [] });
    issued(result);
  }
});

test('matches Git add for automatic and forced text with explicit EOL attributes', async () => {
  const paths = ['src/forced-lf.ts', 'src/forced-crlf.ts', 'src/auto-lf.ts', 'src/auto-crlf.ts'];
  const contents = (value: string) => Object.fromEntries(paths.map(path => [path, value + '\r\n']));
  const { cwd, env, git, init, commit } = await workspace({ ...contents('old'), [featurePath]: feature(paths) });
  init();
  commit();
  await put(cwd, {
    ...contents('new'),
    '.gitattributes': [
      'src/forced-lf.ts text eol=lf', 'src/forced-crlf.ts text eol=crlf',
      'src/auto-lf.ts text=auto eol=lf', 'src/auto-crlf.ts text=auto eol=crlf',
    ].join('\n'),
  });
  const result = await review(cwd, env);
  issued(result);
  git('add', '--', 'src');
  const files = paths.map(path => ({ path, bytes: git('show', ':' + path) }));
  expect(files.map(file => file.bytes.toString())).toStrictEqual(['new\n', 'new\n', 'new\r\n', 'new\r\n']);
  expect(result.watch).toStrictEqual(reviewWatchPaths({
    environment: { kind: 'git', source: 'HEAD', previousPaths: paths }, files,
  }, paths));
});
