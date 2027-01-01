import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { expectStored, feature, featurePath, issued, move, refused, repository } from './review-git-fixtures.ts';
import { put } from './workspace.ts';

const code = 'src/a.ts';

test.each([
  ['src', 'Src', 'filter=upper', 'V2\r\n'], ['src', 'Src', 'text', 'v2\n'], ['App', 'app', 'filter=upper', 'V2\r\n'],
])('compares attributes of the tracked name after renaming %s to %s (%s)', async (from, to, attribute, stored) => {
  const nested = from === 'App';
  const { root, git, commit, review } = await repository({
    [featurePath]: feature('src/*.ts'), [code]: 'v1\n', 'src/.gitattributes': 'a.ts ' + attribute + '\n',
  }, nested ? 'App' : '.');
  commit();
  const parent = nested ? 'App/' : '';
  const before = await review('gate1+2');
  if (attribute === 'text') issued(before, [code]);
  git('config', 'filter.upper.clean', 'tee ran | tr a-z A-Z');
  await move(root, from, to);
  const cwd = nested ? join(root, 'app') : root;
  const actual = nested ? code : 'Src/a.ts';
  await put(cwd, { [actual]: 'v2\r\n' });

  // 属性が残っていれば、どちらの表記でも同じ変換になる。
  const kept = await review('gate1+2', cwd);
  if (attribute === 'text') {
    issued(kept, [code]);
    expect(kept.reviewHash).not.toBe(before.reviewHash);
  } else refused(kept, 'code_unavailable');

  await rm(join(cwd, nested ? 'src' : 'Src', '.gitattributes'));
  refused(await review('gate1+2', cwd), 'code_unavailable');
  expect(existsSync(join(root, 'ran'))).toBe(false);
  if (existsSync(join(root, parent + code))) {
    git('add', '-u', '--', parent + code);
    expect(git('show', ':' + parent + code).toString()).toBe(stored);
  }
});

test.each(['b.ts', '*.md'])('checks a file added after the directory rename against recorded attributes for %s', async pattern => {
  const { root, commit, review } = await repository({
    [featurePath]: feature('src/b.ts'), [code]: 'old\n', 'src/.gitattributes': pattern + ' text\n',
  });
  commit();
  await move(root, 'src', 'Src');
  await rm(join(root, 'Src/.gitattributes'));
  await put(root, { 'Src/b.ts': 'new\r\n' });
  const result = await review('gate1+2');
  // Git は追加したファイルを元のディレクトリ名で記録する。
  if (pattern === 'b.ts') refused(result, 'code_unavailable');
  else issued(result, ['src/b.ts']);
});

test('finds omitted attributes of a renamed directory in a sparse checkout', async () => {
  const { root, git, commit, review } = await repository({
    [featurePath]: feature('src/*.ts'), [code]: 'v1\n', 'src/.gitattributes': 'a.ts text\n',
  });
  commit();
  git('sparse-checkout', 'set', '--no-cone', '/*', '!/src/.gitattributes');
  await put(root, { [code]: 'v2\r\n' });
  const result = await review('gate1+2');
  git('add', '--', code);
  expectStored(result, ['src/*.ts'], { [code]: git('show', ':' + code) });
  expect(git('show', ':' + code).toString()).toBe('v2\n');
  git('reset', '-q', '--', code);
  await move(root, 'src', 'Src');
  refused(await review('gate1+2'), 'code_unavailable');
});

test('does not mix restored attributes with the line endings of the tracked name', async () => {
  const { root, git, commit, review } = await repository({
    [featurePath]: feature('src/*.ts'), [code]: 'v1\r\n', '.gitattributes': '*.md -text\n', 'src/.gitattributes': '*.md text\n',
  });
  commit();
  await put(root, { 'src/.gitattributes': 'a.ts text\n' });
  git('add', 'src/.gitattributes');
  git('commit', '-qm', 'attributes');
  git('config', 'core.autocrlf', 'true');
  await put(root, { 'src/.gitattributes': '\n', [code]: 'v2\r\n' });
  const result = await review('gate1+2');
  git('add', '-u', '--', code);
  expect(git('show', ':' + code).toString()).toBe('v2\r\n');
  expectStored(result, ['src/*.ts'], { [code]: Buffer.from('v2\r\n') });
  await rm(join(root, '.gitattributes'));
  await move(root, 'src', 'Src');
  refused(await review('gate1+2'), 'code_unavailable');
});

test.each([
  'docs/.gitattributes', 'packages/other/.gitattributes', 'packages/app/docs/.gitattributes',
  'packages/app/src/sub/.gitattributes', 'packages/app/srcs/.gitattributes',
])('ignores the removal of unrelated attributes at %s', async unrelated => {
  const { root, git, commit, review } = await repository({
    [featurePath]: feature(code), [code]: 'old\n', 'src/.gitattributes': '*.ts -text\n',
  }, 'packages/app');
  await put(root, { [unrelated]: '*.md -text\n' });
  commit();
  const cwd = join(root, 'packages/app');
  await put(cwd, { 'src/.gitattributes': '*.ts text\n', [code]: 'new\r\n' });
  const before = await review('gate1+2');
  issued(before, [code]);
  await rm(join(root, unrelated));
  const after = await review('gate1+2');
  git('add', '--', 'packages/app/' + code);
  const stored = git('show', ':packages/app/' + code);
  expect(stored.toString()).toBe('new\n');
  expectStored(after, [code], { [code]: stored });
  expect(after).toStrictEqual(before);
});

test.each([
  '.gitattributes', 'packages/.gitattributes', 'packages/app/.gitattributes', 'packages/app/src/.gitattributes',
])('uses the recorded attributes when the ancestor file %s is missing', async ancestor => {
  const { root, git, commit, review } = await repository({ [featurePath]: feature(code), [code]: 'old\n' }, 'packages/app');
  await put(root, { [ancestor]: 'a.ts -text\n' });
  commit();
  git('config', 'core.autocrlf', 'true');
  await rm(join(root, ancestor));
  const cwd = join(root, 'packages/app');
  const hashes = new Set();
  for (const bytes of ['new\r\n', 'new\n']) {
    await put(cwd, { [code]: bytes });
    const result = await review('gate1+2');
    git('add', '--', 'packages/app/' + code);
    const stored = git('show', ':packages/app/' + code);
    expect(stored.toString()).toBe(bytes);
    expectStored(result, [code], { [code]: stored });
    hashes.add(result.reviewHash);
  }
  expect(hashes.size).toBe(2);

  await put(root, { [ancestor]: 'a.ts filter=upper\n' });
  git('add', '--', ancestor);
  await rm(join(root, ancestor));
  git('config', 'filter.upper.clean', 'tee ran | tr a-z A-Z');
  refused(await review('gate1+2'), 'code_unavailable');
  expect(existsSync(join(root, 'ran'))).toBe(false);
});

test('accepts the same attributes listed in a different order', async () => {
  const { root, git, commit, review } = await repository({
    [featurePath]: feature(code), [code]: 'old\n', '.gitattributes': '*.ts text\n*.ts owner=app\n*.ts eol=lf\n', 'src/.gitattributes': '*.md text\n',
  });
  commit();
  await put(root, { '.gitattributes': '*.ts eol=lf\n*.ts owner=app\n*.ts text\n', [code]: 'new\r\n' });
  await rm(join(root, 'src/.gitattributes'));
  const list = (...source: string[]) => git(...source, 'check-attr', '--all', '--', code).toString().trimEnd().split('\n');
  const [current, recorded] = [list(), list('--attr-source=HEAD')];
  expect(current).not.toStrictEqual(recorded);
  expect(current.toSorted()).toStrictEqual(recorded.toSorted());
  const result = await review('gate1+2');
  git('add', '--', code);
  expect(git('show', ':' + code).toString()).toBe('new\n');
  expectStored(result, [code], { [code]: Buffer.from('new\n') });
});

test('ignores a removed attributes file only after Git also stops tracking it', async () => {
  const { root, git, commit, review } = await repository({
    [featurePath]: feature(code), [code]: 'old\n', 'src/.gitattributes': '*.ts -text\n',
  });
  commit();
  git('config', 'core.autocrlf', 'true');
  await put(root, { [code]: 'new\r\n' });
  git('rm', '-q', '--', 'src/.gitattributes');
  const result = await review('gate1+2');
  git('add', '--', code);
  expect(git('show', ':' + code).toString()).toBe('new\n');
  expectStored(result, [code], { [code]: Buffer.from('new\n') });
});
