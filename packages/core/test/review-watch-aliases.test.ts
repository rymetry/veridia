import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, rename, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { calculateReview, openArtifactReader, readReviewInput, reviewWatchPaths } from '../src/index.ts';
import * as fileOps from '../src/file-ops.ts';
import { now, plan } from './gate-fixtures.ts';
import { feature, featurePath, issued, review, workspace } from './review-watch-fixtures.ts';
import { put } from './workspace.ts';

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
