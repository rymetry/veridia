import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, link, lstat, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { openAs } from './git.ts';
import { expectStored, feature, featurePath, issued, move, refused, repository } from './review-git-fixtures.ts';
import { put, type Files } from './workspace.ts';

/** Git が別名とみなす親の改名。ファイルシステムが同じ名前とみなす環境では、旧名の追跡が残る。 */
const renames = [['Ö', 'ö'], ['cafe\u0301', 'café']] as const;

async function renamed(files: Files, [from, to]: readonly [from: string, to: string] = renames[0], config = {}) {
  const fixture = await repository(files, from + '/app', { 'core.precomposeunicode': 'false', ...config });
  fixture.commit();
  if (from !== from.normalize()) fixture.git('config', 'core.precomposeunicode', 'true');
  await move(fixture.root, from, to);
  const cwd = join(fixture.root, to, 'app');
  const aliased = existsSync(fixture.cwd);
  return { ...fixture, cwd, aliased, review: (gate: 'gate1' | 'gate1+2' = 'gate1+2') => fixture.review(gate, cwd) };
}

test.each(renames)('watches an addition beside names tracked under the former parent %s', async (...names) => {
  const { cwd, git, review } = await renamed({ [featurePath]: feature('Src/new.ts'), 'src/other.md': 'other' }, names);
  await move(cwd, 'src', 'Src');
  await put(cwd, { 'Src/new.ts': 'first' });
  const first = await review();
  issued(first, ['Src/new.ts']);
  git('-C', cwd, 'add', '--', 'Src/new.ts');
  expect(git('-C', cwd, 'ls-files', '-z', '--', 'Src').toString()).toBe('Src/new.ts\0');
  const staged = await review();
  issued(staged, ['Src/new.ts']);
  expect(staged.watch).toMatchObject({ baseline: first.watch?.ok ? { digest: first.watch.baseline.digest } : {} });
  await put(cwd, { 'Src/new.ts': 'second' });
  const second = await review();
  issued(second, ['Src/new.ts']);
  expect(second.reviewHash).not.toBe(staged.reviewHash);
});

test.each([
  ['src/A.ts', false], ['Src/A.ts', true], ['Src/a.ts', true],
])('refuses a new name %s of an entry tracked only under the former parent', async (path, directory) => {
  const { cwd, git, root, aliased, review } = await renamed({ [featurePath]: feature(path), 'src/a.ts': 'one', 'src/b.ts': 'two' });
  if (directory) await move(cwd, 'src', 'Src');
  if (path.endsWith('A.ts')) await move(cwd, (directory ? 'Src' : 'src') + '/a.ts', path);
  const result = await review();
  if (aliased) refused(result, 'code_unavailable');
  else issued(result, [path]);

  await put(cwd, { [featurePath]: feature('src/unrelated.ts') });
  issued(await review('gate1'));
  git('-C', root, 'rm', '-rq', '--cached', '--', 'Ö');
  git('add', '--all');
  await put(cwd, { [featurePath]: feature(path) });
  issued(await review('gate1'));
  const settled = await review();
  expect(settled.watch).toMatchObject({ ok: true, matches: [path] });
});

test('applies ignore rules to untracked directories despite a former tracked spelling', async () => {
  const { cwd, git, review } = await renamed({ [featurePath]: feature('src/**/*.ts'), 'src/notes.md': 'notes' });
  await put(cwd, { '.gitignore': '/src/\n', 'src/lib.ts': 'nested' });
  git('init', '-q', '--template=', join(cwd, 'src'));
  const ignored = await review();
  issued(ignored, []);
  await put(cwd, { '.gitignore': '' });
  refused(await review(), 'code_unavailable');
});

test('does not follow a link that replaced a directory tracked under the former parent', async () => {
  const { cwd, review } = await renamed({ [featurePath]: feature('src/*.ts'), 'lib/a.ts': 'old' });
  await rm(join(cwd, 'lib'), { recursive: true });
  await put(cwd, { 'src/a.ts': 'new' });
  await openAs(cwd, 'lib', 'src');
  const before = await review();
  issued(before, ['src/a.ts']);
  await put(cwd, { 'src/a.ts': 'edited' });
  expect(issued(await review(), ['src/a.ts'])).not.toBe(before.reviewHash);
});

test('does not inspect unrelated directories tracked under the former parent', async () => {
  const { cwd, review } = await renamed({ [featurePath]: feature('src/*.ts'), 'docs/sub/readme.md': 'docs' });
  await put(cwd, { 'src/a.ts': 'new' });
  const before = await review();
  issued(before, ['src/a.ts']);
  const docs = join(cwd, 'docs');
  await chmod(docs, 0);
  onTestFinished(() => chmod(docs, 0o755));
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    await expect(lstat(join(docs, 'sub'))).rejects.toMatchObject({ code: 'EACCES' });
  }
  expect(await review()).toStrictEqual(before);
});

test.each([
  ['true', 'note.txt', false], ['true', 'Note.txt', false], ['false', 'Note.txt', true],
])('separates a hard link from a name tracked under the former parent (ignorecase=%s, %s)', async (fold, name, ambiguous) => {
  const { cwd, aliased, review } = await renamed(
    { [featurePath]: feature('src/*.ts'), 'src/note.txt': 'linked' }, renames[0], { 'core.ignorecase': fold },
  );
  await move(cwd, 'src/note.txt', 'src/' + name);
  await link(join(cwd, 'src', name), join(cwd, 'src/new.ts'));
  const result = await review();
  if (aliased && ambiguous) refused(result, 'code_unavailable');
  else issued(result, ['src/new.ts']);
});

test('refuses a submodule directory renamed along with the former parent', async () => {
  const { cwd, git, aliased, review } = await renamed({ [featurePath]: feature('src/*.ts') });
  git('update-index', '--add', '--cacheinfo', ['160000', git('rev-parse', 'HEAD').toString().trim(), 'Ö/app/vendor'].join());
  await put(cwd, { 'Vendor/a.ts': 'local', 'src/a.ts': 'new' });
  issued(await review(), ['src/a.ts']);
  await put(cwd, { [featurePath]: feature('Vendor/*.ts') });
  const result = await review();
  if (aliased) refused(result, 'code_unavailable');
  else issued(result, ['Vendor/a.ts']);
});

test.each([['app', 'App'], ['App', 'app'], ['App', 'APP']])(
  'separates colliding tracked prefixes from a renamed workspace (%s, %s)', async (path, other) => {
    const { cwd, git, commit, review } = await repository({
      [featurePath]: feature('src/*.ts'), 'src/a.ts': 'lf\n', 'docs/a.md': 'docs\n',
    }, path);
    commit();
    await put(cwd, { crlf: 'crlf\r\n' });
    const oid = git('hash-object', '-w', '--', path + '/crlf').toString().trim();
    const entry = (name: string) => git('update-index', '--add', '--cacheinfo', ['100644', oid, other + name].join());
    const before = await review('gate1+2');
    issued(before, ['src/a.ts']);
    entry('/docs/a.md');
    expect(await review('gate1+2')).toStrictEqual(before);
    entry('/src/a.ts');
    issued(await review('gate1'));
    refused(await review('gate1+2'), 'code_unavailable');
    git('update-index', '--force-remove', path + '/src/a.ts');
    const renamedOnly = await review('gate1+2');
    issued(renamedOnly, ['src/a.ts']);
    expect(renamedOnly.watch).toStrictEqual(before.watch);
  },
);

test('reads each file with the metadata of its own tracked prefix', async () => {
  const paths = ['src/*.ts'];
  const { cwd, git, commit, review } = await repository({
    [featurePath]: feature(...paths), 'src/a.ts': 'a\r\n', 'src/b.ts': 'b\n',
  }, 'app');
  commit();
  const oid = git('rev-parse', ':app/src/a.ts').toString().trim();
  git('update-index', '--force-remove', 'app/src/a.ts');
  git('update-index', '--add', '--cacheinfo', ['100644', oid, 'App/src/a.ts'].join());
  git('config', 'core.autocrlf', 'true');
  await put(cwd, { 'src/a.ts': 'edit\r\n', 'src/b.ts': 'edit\r\n' });
  // 追跡済みの CRLF は自動変換でも保たれ、LF で追跡中のファイルだけが変換される。
  expectStored(await review('gate1+2'), paths, {
    'src/a.ts': Buffer.from('edit\r\n'), 'src/b.ts': Buffer.from('edit\n'),
  });
});

test.each([['SRC', 'src'], ['src', 'SRC']])(
  'checks every former spelling of a directory when only %s contains the watched file',
  async (child, other) => {
    const { cwd, git, aliased, review } = await renamed(
      { [featurePath]: feature('Src/a.ts'), [child + '/a.ts']: 'original' }, renames[0], { 'core.ignorecase': 'false' },
    );
    const original = 'Ö/app/' + child + '/a.ts';
    const oid = git('rev-parse', ':' + original).toString().trim();
    git('update-index', '--add', '--cacheinfo', ['100644', oid, 'Ö/app/' + other + '/readme'].join());
    await move(cwd, child, 'Src');
    const result = await review();
    if (aliased) refused(result, 'code_unavailable');
    else issued(result, ['Src/a.ts']);
    git('update-index', '--force-remove', original);
    issued(await review(), ['Src/a.ts']);
  },
);

test('refuses file-vs-directory collisions across case-variant parents with ignore or rename', async () => {
  const { cwd, git, commit, review } = await repository({
    [featurePath]: feature('src/*.ts'), 'src/a.ts': 'export const a = 1;\n',
  }, 'app', { 'core.ignorecase': 'true' });
  commit();
  await put(cwd, { '.gitignore': '/src/\n' });
  const oid = git('rev-parse', 'HEAD:app/src/a.ts').toString().trim();
  git('update-index', '--force-remove', 'app/src/a.ts');
  git('update-index', '--add', '--cacheinfo', ['100644', oid, 'App/src/a.ts'].join());
  git('update-index', '--add', '--cacheinfo', ['100644', oid, 'app/src'].join());
  refused(await review('gate1+2'), 'code_unavailable');

  await put(cwd, { '.gitignore': '' });
  await move(cwd, 'src', 'Src');
  refused(await review('gate1+2'), 'code_unavailable');

  await move(cwd, 'Src', 'src');
  git('update-index', '--force-remove', 'App/src/a.ts');
  git('update-index', '--force-remove', 'app/src');
  git('update-index', '--add', '--cacheinfo', ['100644', oid, 'App/src'].join());
  git('update-index', '--add', '--cacheinfo', ['100644', oid, 'app/src/other.md'].join());
  await put(cwd, { [featurePath]: feature('src') });
  refused(await review('gate1+2'), 'code_unavailable');
  await put(cwd, { [featurePath]: feature('src/*.ts') });
  refused(await review('gate1+2'), 'code_unavailable');

  git('update-index', '--force-remove', 'App/src');
  git('update-index', '--force-remove', 'app/src/other.md');
  git('update-index', '--add', '--cacheinfo', ['100644', oid, 'app/src/a.ts'].join());
  git('update-index', '--add', '--cacheinfo', ['100644', oid, 'App/docs/a.md'].join());
  git('update-index', '--add', '--cacheinfo', ['100644', oid, 'app/docs'].join());
  issued(await review('gate1+2'), ['src/a.ts']);
});

test.each([
  ['src', 'src/other.md'], ['src/other.md', 'src'], ['src', 'src'],
])('refuses a conflict between %s and %s when the worktree has a watched directory', async (ours, theirs) => {
  const { root, env, git, commit, review } = await repository({
    [featurePath]: feature('src/*.ts'), 'src/a.ts': 'a\n',
  });
  commit();
  const oid = git('rev-parse', 'HEAD:src/a.ts').toString().trim();
  git('update-index', '--force-remove', 'src/a.ts');
  execFileSync('git', ['update-index', '--index-info'], {
    cwd: root, env, input: `100644 ${oid} 2\t${ours}\n100644 ${oid} 3\t${theirs}\n`,
  });
  refused(await review('gate1+2'), 'code_unavailable');
});

test.each([
  ['App/src', 'app/src'],
  ['app/src', 'App/src'],
] as const)('keeps unmerged status when %s (unmerged) coexists with %s (stage 0)', async (conflicted, settled) => {
  const { root, env, git, commit, review } = await repository({
    [featurePath]: feature('src/*.ts'), 'src/a.ts': 'export const a = 1;\n',
  }, 'app', { 'core.ignorecase': 'true' });
  commit();
  const oid = git('rev-parse', 'HEAD:app/src/a.ts').toString().trim();
  git('update-index', '--force-remove', 'app/src/a.ts');
  execFileSync('git', ['update-index', '--index-info'], {
    cwd: root, env, input: `100644 ${oid} 2\t${conflicted}\n100644 ${oid} 3\t${conflicted}\n100644 ${oid} 0\t${settled}\n`,
  });
  refused(await review('gate1+2'), 'code_unavailable');

  git('update-index', '--force-remove', conflicted, settled);
  git('update-index', '--add', '--cacheinfo', `100644,${oid},app/src/a.ts`);
  const docsConflicted = conflicted.replace(/src$/, 'docs');
  const docsSettled = settled.replace(/src$/, 'docs');
  execFileSync('git', ['update-index', '--index-info'], {
    cwd: root, env, input: `100644 ${oid} 2\t${docsConflicted}\n100644 ${oid} 3\t${docsConflicted}\n100644 ${oid} 0\t${docsSettled}\n`,
  });
  await put(join(root, 'app'), { 'docs/readme.md': 'unrelated\n' });
  issued(await review('gate1+2'), ['src/a.ts']);
});

test.each([
  ['Src/*.ts', 'Src/a.ts', 'App/src/other.md', 'app/src', false],
  ['Src/*.ts', 'Src/a.ts', 'App/src', 'app/src/other.md', false],
  ['Src/*.ts', 'Src/a.ts', 'App/src', 'app/src/other.md', true],
  ['Src/*.ts', 'Src/a.ts', 'App/src/other.md', 'app/src', true],
  ['a/B/*.ts', 'a/B/c.ts', 'App/a/b/other.md', 'app/a/b', false],
  ['a/B/*.ts', 'a/B/c.ts', 'App/a/b', 'app/a/b/other.md', false],
  ['a/B/*.ts', 'a/B/c.ts', 'App/a/b', 'app/a/b/other.md', true],
  ['a/B/*.ts', 'a/B/c.ts', 'App/a/b/other.md', 'app/a/b', true],
] as const)(
  'refuses case-variant watchPaths %s (%s) on D/F collision or unmerged conflict (%s vs %s, unmerged=%s)',
  async (pattern, diskFile, first, second, withUnmerged) => {
    const { root, cwd, env, git, commit, review } = await repository({
      [featurePath]: feature(pattern), [diskFile]: 'export const x = 1;\n',
    }, 'app', { 'core.ignorecase': 'true' });
    commit();
    const oid = git('rev-parse', 'HEAD:app/' + diskFile).toString().trim();
    git('update-index', '--force-remove', 'app/' + diskFile);
    const lines = [first, second].flatMap(entry => {
      const isFileEntry = !entry.endsWith('/other.md');
      return withUnmerged && isFileEntry
        ? [`100644 ${oid} 2\t${entry}`, `100644 ${oid} 3\t${entry}`]
        : [`100644 ${oid} 0\t${entry}`];
    });
    execFileSync('git', ['update-index', '--index-info'], { cwd: root, env, input: lines.join('\n') + '\n' });
    refused(await review('gate1+2'), 'code_unavailable');

    git('update-index', '--force-remove', first, second);
    git('update-index', '--add', '--cacheinfo', `100644,${oid},app/${diskFile}`);
    const outsideLines = [first, second].flatMap(entry => {
      const moved = entry.replace(/\/(src|a\/b)/, '/docs');
      const isFileEntry = !moved.endsWith('/other.md');
      return withUnmerged && isFileEntry
        ? [`100644 ${oid} 2\t${moved}`, `100644 ${oid} 3\t${moved}`]
        : [`100644 ${oid} 0\t${moved}`];
    });
    execFileSync('git', ['update-index', '--index-info'], { cwd: root, env, input: outsideLines.join('\n') + '\n' });
    await put(cwd, { 'Docs/x.ts': 'export const ok = 1;\n' });
    issued(await review('gate1+2'), [diskFile]);
  },
);

test('retains ambiguity across three conflicting entries, watched files, links, and case-variant gitlinks', async () => {
  const { root, cwd, env, git, commit, review } = await repository({
    [featurePath]: feature('Src/*.ts'), 'Src/a.ts': 'export const a = 1;\n',
  }, 'app', { 'core.ignorecase': 'true' });
  commit();
  const oid = git('rev-parse', 'HEAD:app/Src/a.ts').toString().trim();
  const headCommit = git('rev-parse', 'HEAD').toString().trim();

  git('update-index', '--force-remove', 'app/Src/a.ts');
  execFileSync('git', ['update-index', '--index-info'], {
    cwd: root, env,
    input: `100644 ${oid} 0\tApp/SRC/a.md\n100644 ${oid} 0\tapp/src/b.md\n100644 ${oid} 0\tapp/src/c.md\n`,
  });
  refused(await review('gate1+2'), 'code_unavailable');

  git('update-index', '--force-remove', 'App/SRC/a.md', 'app/src/b.md', 'app/src/c.md');
  await rm(join(cwd, 'Src'), { recursive: true });
  await put(cwd, { [featurePath]: feature('Src'), Src: 'file\n' });
  execFileSync('git', ['update-index', '--index-info'], {
    cwd: root, env,
    input: `100644 ${oid} 2\tApp/src\n100644 ${oid} 3\tApp/src\n100644 ${oid} 0\tapp/src\n`,
  });
  refused(await review('gate1+2'), 'code_unavailable');

  await rm(join(cwd, 'Src'));
  await put(cwd, { [featurePath]: feature('Src/*.ts'), 'notes.md': 'note\n', 'target/x.ts': 'x\n' });
  await symlink(join(cwd, 'notes.md'), join(cwd, 'Src'), 'file');
  issued(await review('gate1+2'), []);
  await rm(join(cwd, 'Src'));
  await openAs(cwd, 'Src', 'target');
  refused(await review('gate1+2'), 'code_unavailable');
  await rm(join(cwd, 'target'), { recursive: true });
  refused(await review('gate1+2'), 'code_unavailable');

  await rm(join(cwd, 'Src'));
  git('update-index', '--force-remove', 'App/src', 'app/src');
  git('update-index', '--add', '--cacheinfo', `160000,${headCommit},app/src`);
  await put(cwd, { 'Src/a.ts': 'export const a = 1;\n' });
  refused(await review('gate1+2'), 'code_unavailable');
  git('update-index', '--force-remove', 'app/src');
  git('update-index', '--add', '--cacheinfo', `100644,${oid},app/Src/a.ts`);
  git('update-index', '--add', '--cacheinfo', `160000,${headCommit},app/docs`);
  await put(cwd, { 'Docs/ok.ts': 'export const ok = 1;\n' });
  issued(await review('gate1+2'), ['Src/a.ts']);
});
