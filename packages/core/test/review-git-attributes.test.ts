import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { expectStored, feature, featurePath, issued, move, refused, repository } from './review-git-fixtures.ts';
import { put } from './workspace.ts';

const code = 'src/a.ts';

test.each([
  ['ident', 'iden=tset'],
  ['a=xb c=z', 'a=x bc=z'],
])('keeps Git attribute names and values distinct for %s and %s', async (recorded, current) => {
  const { root, commit, review } = await repository({
    [featurePath]: feature(code), [code]: 'data\n',
    '.gitattributes': '*.ts ' + recorded + '\n', 'src/.gitattributes': '*.md text\n',
  });
  commit();
  await rm(join(root, 'src/.gitattributes'));
  issued(await review('gate1+2'), [code]);
  await put(root, { '.gitattributes': '*.ts ' + current + '\n' });
  refused(await review('gate1+2'), 'code_unavailable');
});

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

const added = 'src/sub/b.ts';

test.each(['App/.gitattributes', 'App/src/.gitattributes', 'App/src/sub/.gitattributes'])(
  'checks an addition against attributes recorded at %s before the workspace was renamed', async recorded => {
    const { root, git, commit, review } = await repository({ [featurePath]: feature(added), 'src/sub/a.ts': 'v1\n' }, 'App');
    await put(root, { [recorded]: 'b.ts filter=upper\n' });
    commit();
    git('config', 'filter.upper.clean', 'tee ran | tr a-z A-Z');
    await move(root, 'App', 'app');
    await rm(join(root, recorded.replace('App', 'app')));
    const cwd = join(root, 'app');
    await put(cwd, { [added]: 'v2\n' });
    refused(await review('gate1+2', cwd), 'code_unavailable');
    issued(await review('gate1', cwd));
    expect(existsSync(join(root, 'ran'))).toBe(false);
    if (!existsSync(join(root, 'App'))) return;
    // Git はどちらの表記で追加しても元の名前で記録するが、適用する属性は変わる。
    for (const [parent, stored] of [['app/', 'v2\n'], ['App/', 'V2\n']] as const) {
      git('add', '--', parent + added);
      expect(git('show', ':App/' + added).toString()).toBe(stored);
      git('update-index', '--force-remove', 'App/' + added);
    }
  },
);

test.each([
  ['kept', 'App/src/.gitattributes', 'b.ts text\n', 'v2\n'],
  ['removed', 'App/src/.gitattributes', '*.md filter=upper\n', 'v2\r\n'],
  ['removed', 'App/src/other/.gitattributes', 'b.ts filter=upper\n', 'v2\r\n'],
  ['removed', 'App-old/src/sub/.gitattributes', 'b.ts filter=upper\n', 'v2\r\n'],
] as const)('accepts an addition to a renamed workspace with %s attributes at %s (%j)', async (state, recorded, text, stored) => {
  const { root, commit, review } = await repository({ [featurePath]: feature(added), 'src/sub/a.ts': 'v1\n' }, 'App');
  await put(root, { [recorded]: text });
  commit();
  await move(root, 'App', 'app');
  if (state === 'removed') await rm(join(root, recorded.replace('App/', 'app/')));
  const cwd = join(root, 'app');
  await put(cwd, { [added]: 'v2\r\n' });
  const result = await review('gate1+2', cwd);
  expectStored(result, [added], { [added]: Buffer.from(stored) });
});

test.each([
  ['Packages/.gitattributes', true], ['Packages/other/.gitattributes', false], ['Packages/App-old/.gitattributes', false],
])('checks an untracked workspace against attributes of its renamed parent only (%s)', async (recorded, related) => {
  const { root, git, review } = await repository({ [featurePath]: feature(added), [added]: 'v2\r\n' }, 'Packages/app');
  await put(root, { [recorded]: 'b.ts text\n' });
  git('add', '--', recorded);
  git('commit', '-qm', 'attributes');
  await move(root, 'Packages', 'packages');
  await rm(join(root, recorded.replace('Packages', 'packages')));
  const result = await review('gate1+2', join(root, 'packages/app'));
  if (related) refused(result, 'code_unavailable');
  else issued(result, [added]);
});

test.each(['PACKAGES', 'packages/APP/src'])('checks an addition against attributes of the colliding parent %s', async parent => {
  const { root, git, commit, review } = await repository({ [featurePath]: feature(added), 'src/sub/a.ts': 'v1\n' }, 'packages/app');
  await put(root, { attributes: '*.ts text\n' });
  commit();
  await put(root, { ['packages/app/' + added]: 'v2\r\n' });
  const oid = git('rev-parse', ':attributes').toString().trim();
  const entry = (name: string) => git('update-index', '--add', '--cacheinfo', ['100644', oid, parent + '/' + name].join());
  entry('readme');
  issued(await review('gate1+2'), [added]);
  entry('.gitattributes');
  refused(await review('gate1+2'), 'code_unavailable');
  // 追跡済みのファイルには、記録された名前の属性だけが適用される。
  await rm(join(root, 'packages/app', added));
  await put(root, { ['packages/app/' + featurePath]: feature('src/sub/a.ts') });
  issued(await review('gate1+2'), ['src/sub/a.ts']);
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

test.each([
  ['text=auto', 'texta=uto'],
  ['channel=reviewx text', 'channel=review xtext'],
])('keeps field boundaries when checking %s against %s in the working tree', async (recorded, current) => {
  const { root, git, commit, review } = await repository({
    [featurePath]: feature(code), [code]: 'old\n', '.gitattributes': '*.ts ' + recorded + '\n', 'src/.gitattributes': '*.md text\n',
  });
  commit();
  await put(root, { '.gitattributes': '*.ts ' + current + '\n', [code]: 'new\r\n' });
  await rm(join(root, 'src/.gitattributes'));
  refused(await review('gate1+2'), 'code_unavailable');
  git('add', '--', code);
  expect(git('show', ':' + code).toString()).toBe('new\r\n');
});

test.each([
  ['removed', 'text=unset', '-text', 'true'],
  ['removed', '-text', 'text=unset', 'true'],
  ['sparse', 'text=unset', '-text', 'true'],
  ['sparse', '-text', 'text=unset', 'true'],
  ['removed', 'text=set', 'text', 'false'],
  ['removed', 'text', 'text=set', 'false'],
  ['sparse', 'text=set', 'text', 'false'],
  ['sparse', 'text', 'text=set', 'false'],
] as const)(
  'refuses %s ancestor attributes when HEAD %s differs from working tree %s (autocrlf=%s)',
  async (omission, recorded, current, autocrlf) => {
    const untracked = 'src/new.ts';
    for (const target of [code, untracked]) {
      const { root, git, commit, review } = await repository({
        [featurePath]: feature(target),
        [code]: 'old\n',
        '.gitattributes': '*.ts ' + recorded + '\n',
        'src/.gitattributes': '*.md text\n',
      }, '.', { 'core.autocrlf': autocrlf });
      commit();
      await put(root, { '.gitattributes': '*.ts ' + current + '\n', [target]: 'new\r\n' });
      if (omission === 'removed') await rm(join(root, 'src/.gitattributes'));
      else git('sparse-checkout', 'set', '--no-cone', '/*', '!/src/.gitattributes');

      refused(await review('gate1+2'), 'code_unavailable');

      // 実 git add が保存する blob ID の差を確認する。
      const blobFor = async (content: string) => {
        await put(root, { [target]: content });
        git('add', '--', target);
        return git('rev-parse', ':' + target).toString().trim();
      };
      const sameBlob = current === 'text' || (autocrlf === 'true' && current !== '-text');
      const lf = await blobFor('new\n');
      const crlf = await blobFor('new\r\n');
      expect(lf === crlf).toBe(sameBlob);
    }
  },
);

test.each([
  ['removed', '-text', 'true'],
  ['sparse', '-text', 'true'],
  ['removed', 'text', 'false'],
  ['sparse', 'text', 'false'],
] as const)(
  'matches real git add blob IDs when %s ancestor attributes agree on %s (autocrlf=%s)',
  async (omission, attr, autocrlf) => {
    const untracked = 'src/new.ts';
    const { root, git, commit, review } = await repository({
      [featurePath]: feature('src/*.ts'),
      [code]: 'old\n',
      '.gitattributes': '*.ts ' + attr + '\n',
      'src/.gitattributes': '*.md text\n',
    }, '.', { 'core.autocrlf': autocrlf });
    commit();
    if (omission === 'removed') await rm(join(root, 'src/.gitattributes'));
    else git('sparse-checkout', 'set', '--no-cone', '/*', '!/src/.gitattributes');

    for (const content of ['new\n', 'new\r\n']) {
      await put(root, { [code]: content, [untracked]: content });
      const result = await review('gate1+2');
      git('add', '--', code, untracked);
      const expected = { [code]: git('show', ':' + code), [untracked]: git('show', ':' + untracked) };
      expectStored(result, ['src/*.ts'], expected);
      git('reset', '-q', '--', untracked);
    }
  },
);
