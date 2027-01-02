import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { calculateReview, openArtifactReader, readReviewInput } from '../src/index.ts';
import { expectStored, feature, featurePath, issued, move, refused, repository } from './review-git-fixtures.ts';
import { now, plan } from './gate-fixtures.ts';
import { put, type Files } from './workspace.ts';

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

  const kept = await review('gate1+2', cwd);
  const trackedAttrPresent = existsSync(join(root, parent + 'src/.gitattributes'));
  if (attribute === 'text' && trackedAttrPresent) {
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

test.each(['b.ts', '*.md'])('refuses an addition after renaming a directory whose tracked .gitattributes (%s) was removed', async pattern => {
  const { root, git, commit, review } = await repository({
    [featurePath]: feature('src/b.ts'), [code]: 'old\n', 'src/.gitattributes': pattern + ' text\n',
  });
  commit();
  await move(root, 'src', 'Src');
  await rm(join(root, 'Src/.gitattributes'));
  await put(root, { 'Src/b.ts': 'new\r\n' });
  refused(await review('gate1+2'), 'code_unavailable');
  git('rm', '-q', '--cached', '--', 'src/.gitattributes');
  issued(await review('gate1+2'), ['src/b.ts']);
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
  ['kept', 'App/src/.gitattributes', 'b.ts text\n', 'v2\n', true],
  ['removed', 'App/src/.gitattributes', '*.md filter=upper\n', 'v2\r\n', false],
  ['removed', 'App/src/other/.gitattributes', 'b.ts filter=upper\n', 'v2\r\n', true],
  ['removed', 'App-old/src/sub/.gitattributes', 'b.ts filter=upper\n', 'v2\r\n', true],
] as const)('handles an addition to a renamed workspace with %s attributes at %s (%j)', async (state, recorded, text, stored, allowedIfPresent) => {
  const { root, commit, review } = await repository({ [featurePath]: feature(added), 'src/sub/a.ts': 'v1\n' }, 'App');
  await put(root, { [recorded]: text });
  commit();
  await move(root, 'App', 'app');
  if (state === 'removed') await rm(join(root, recorded.replace('App/', 'app/')));
  const cwd = join(root, 'app');
  await put(cwd, { [added]: 'v2\r\n' });
  const result = await review('gate1+2', cwd);
  const ancestorMissing = state === 'kept' && recorded === 'App/src/.gitattributes' && !existsSync(join(root, recorded));
  if (allowedIfPresent && !ancestorMissing) expectStored(result, [added], { [added]: Buffer.from(stored) });
  else refused(result, 'code_unavailable');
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

test('refuses sparse-omitted ancestor attributes before and after a directory rename and accepts after expanding', async () => {
  const { root, git, commit, review } = await repository({
    [featurePath]: feature('src/*.ts'), [code]: 'v1\n', 'src/.gitattributes': 'a.ts text\n',
  });
  commit();
  git('sparse-checkout', 'set', '--no-cone', '/*', '!/src/.gitattributes');
  await put(root, { [code]: 'v2\r\n' });
  refused(await review('gate1+2'), 'code_unavailable');

  git('sparse-checkout', 'add', '/src/.gitattributes');
  const expanded = await review('gate1+2');
  git('add', '--', code);
  expectStored(expanded, ['src/*.ts'], { [code]: git('show', ':' + code) });
  expect(git('show', ':' + code).toString()).toBe('v2\n');
  git('reset', '-q', '--', code);

  git('sparse-checkout', 'set', '--no-cone', '/*', '!/src/.gitattributes');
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
])('refuses when the ancestor attributes file %s is missing and matches git add once restored', async ancestor => {
  const { root, git, commit, review } = await repository({ [featurePath]: feature(code), [code]: 'old\n' }, 'packages/app');
  await put(root, { [ancestor]: 'a.ts -text\n' });
  commit();
  git('config', 'core.autocrlf', 'true');
  await rm(join(root, ancestor));
  const cwd = join(root, 'packages/app');
  await put(cwd, { [code]: 'new\r\n' });
  refused(await review('gate1+2'), 'code_unavailable');

  await put(root, { [ancestor]: 'a.ts filter=upper\n' });
  git('add', '--', ancestor);
  await rm(join(root, ancestor));
  git('config', 'filter.upper.clean', 'tee ran | tr a-z A-Z');
  refused(await review('gate1+2'), 'code_unavailable');
  expect(existsSync(join(root, 'ran'))).toBe(false);

  git('checkout', 'HEAD', '--', ancestor);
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
  'refuses %s ancestor attributes even when HEAD and working tree agree on %s, and matches git add after restoration (autocrlf=%s)',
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

    await put(root, { [code]: 'new\r\n', [untracked]: 'new\r\n' });
    refused(await review('gate1+2'), 'code_unavailable');

    if (omission === 'removed') git('checkout', '--', 'src/.gitattributes');
    else git('sparse-checkout', 'add', '/src/.gitattributes');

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

test.each([
  ['App', 'app', 'removed', 'text=set', 'text', 'false'],
  ['App', 'app', 'removed', 'text', 'text=set', 'false'],
  ['App', 'app', 'sparse', 'text=set', 'text', 'false'],
  ['App', 'app', 'sparse', 'text', 'text=set', 'false'],
  ['src', 'Src', 'removed', 'text=unset', '-text', 'true'],
  ['src', 'Src', 'removed', '-text', 'text=unset', 'true'],
  ['src', 'Src', 'sparse', 'text=unset', '-text', 'true'],
  ['src', 'Src', 'sparse', '-text', 'text=unset', 'true'],
] as const)(
  'refuses %s to %s rename with %s sub-attributes when root %s collides with sub %s (autocrlf=%s)',
  async (from, to, omission, rootAttr, subAttr, autocrlf) => {
    const nested = from === 'App';
    const untracked = 'src/new.ts';
    for (const target of [code, untracked]) {
      const { root, git, commit, review } = await repository({
        [featurePath]: feature(target),
        [code]: 'old\n',
        'src/.gitattributes': '*.ts ' + subAttr + '\n',
      }, nested ? 'App' : '.', { 'core.autocrlf': autocrlf });
      await put(root, { '.gitattributes': '*.ts ' + rootAttr + '\n' });
      commit();
      const attrRel = nested ? 'App/src/.gitattributes' : 'src/.gitattributes';
      if (omission === 'sparse') git('sparse-checkout', 'set', '--no-cone', '/*', '!/' + attrRel);
      await move(root, from, to);
      const cwd = nested ? join(root, 'app') : root;
      const diskAttr = join(root, nested ? 'app/src/.gitattributes' : 'Src/.gitattributes');
      if (omission === 'removed') await rm(diskAttr);
      expect(existsSync(diskAttr)).toBe(false);

      const diskTarget = nested ? target : target.replace(/^src\//, 'Src/');
      await put(cwd, { [diskTarget]: 'new\r\n' });
      refused(await review('gate1+2', cwd), 'code_unavailable');

      const trackedPath = (nested ? 'App/' : '') + target;
      if (existsSync(join(root, trackedPath))) {
        const blobFor = async (content: string) => {
          await put(cwd, { [diskTarget]: content });
          git('add', '--', trackedPath);
          return git('rev-parse', ':' + trackedPath).toString().trim();
        };
        const lf = await blobFor('new\n');
        const crlf = await blobFor('new\r\n');
        const subNormalizes = subAttr === 'text' || (autocrlf === 'true' && subAttr !== '-text');
        expect(lf === crlf).toBe(subNormalizes);
      }
    }
  },
);

test.each([
  ['removed', 'ident=set', 'ident'],
  ['removed', 'ident', 'ident=set'],
  ['sparse', 'ident=set', 'ident'],
  ['sparse', 'ident', 'ident=set'],
  ['removed', '-working-tree-encoding', 'working-tree-encoding=unset'],
  ['removed', 'working-tree-encoding=unset', '-working-tree-encoding'],
  ['sparse', '-working-tree-encoding', 'working-tree-encoding=unset'],
  ['sparse', 'working-tree-encoding=unset', '-working-tree-encoding'],
] as const)(
  'refuses %s ancestor attributes when HEAD %s differs from working tree %s',
  async (omission, recorded, current) => {
    const untracked = 'src/new.ts';
    const expanded = '$Id: 0123456789012345678901234567890123456789 $\n';
    for (const target of [code, untracked]) {
      const { root, git, commit, review } = await repository({
        [featurePath]: feature(target),
        [code]: 'old\n',
        '.gitattributes': '*.ts -working-tree-encoding\n',
        'src/.gitattributes': '*.md text\n',
      });
      if (recorded === 'working-tree-encoding=unset') {
        commit();
        await put(root, { '.gitattributes': '*.ts ' + recorded + '\n' });
        git('add', '--', '.gitattributes');
        git('commit', '-qm', 'recorded');
      } else {
        await put(root, { '.gitattributes': '*.ts ' + recorded + '\n' });
        commit();
      }
      if (omission === 'removed') await rm(join(root, 'src/.gitattributes'));
      else git('sparse-checkout', 'set', '--no-cone', '/*', '!/src/.gitattributes');
      await put(root, { '.gitattributes': '*.ts ' + current + '\n', [target]: expanded });

      refused(await review('gate1+2'), 'code_unavailable');

      if (current === 'working-tree-encoding=unset') {
        expect(() => git('add', '--', target)).toThrow();
      } else {
        git('add', '--', target);
        expect(git('show', ':' + target).toString()).toBe(current === 'ident' ? '$Id$\n' : expanded);
      }
    }
  },
);

test.each([
  ['App', 'app', 'text', 'text=set'],
  ['src', 'Src', 'text', 'text=set'],
] as const)(
  'refuses renamed %s to %s under attr.tree=HEAD even when no .gitattributes file is missing',
  async (from, to, rootAttr, subAttr) => {
    const nested = from === 'App';
    const untracked = 'src/new.ts';
    for (const target of [code, untracked]) {
      const { root, git, commit, review } = await repository({
        [featurePath]: feature(target),
        [code]: 'old\n',
        'src/.gitattributes': '*.ts ' + subAttr + '\n',
      }, nested ? 'App' : '.');
      await put(root, { '.gitattributes': '*.ts ' + rootAttr + '\n' });
      commit();
      git('config', 'attr.tree', 'HEAD');
      await move(root, from, to);
      const cwd = nested ? join(root, 'app') : root;
      const diskTarget = nested ? target : target.replace(/^src\//, 'Src/');
      await put(cwd, { [diskTarget]: 'new\r\n' });
      refused(await review('gate1+2', cwd), 'code_unavailable');
    }
  },
);

test.each(['HEAD', 'HEAD:./attrs'] as const)(
  'matches real git add under attr.tree=%s when candidate paths are unambiguous',
  async tree => {
    const { root, cwd, git, commit, review } = await repository({
      [featurePath]: feature(code),
      [code]: 'old\n',
      'attrs/.gitattributes': '*.ts text\n',
    }, 'app');
    await put(root, { '.gitattributes': '*.ts -text\n', 'attrs/.gitattributes': '*.ts -text\n' });
    commit();
    git('config', 'attr.tree', tree);
    await put(cwd, { [code]: 'new\r\n' });
    const result = await review('gate1+2');
    git('-C', cwd, 'add', '--', code);
    const stored = git('show', ':app/' + code);
    expect(stored.toString()).toBe(tree === 'HEAD' ? 'new\r\n' : 'new\n');
    expectStored(result, [code], { [code]: stored });
  },
);

test.each([
  ['an unrelated root macro', '[attr]generated -diff\n*.ts text\n', '', 'v1\n'],
  ['an unrelated root macro and an edit', '[attr]generated -diff\n*.ts text\n', '', 'v2\r\n'],
  ['a repository-wide rule anchored to the recorded path', '', 'App/src/*.ts text\n', 'v2\r\n'],
])('accepts a directory renamed inside a nested workspace under %s', async (_, attributes, info, content) => {
  const { root, cwd, git, commit, review } = await repository({ [featurePath]: feature(code), [code]: 'v1\n' }, 'App');
  await put(root, { '.gitattributes': attributes });
  commit();
  await put(root, { '.git/info/attributes': info });
  await move(cwd, 'src', 'Src');
  await put(cwd, { 'Src/a.ts': content });
  const stored = content.replace('\r\n', '\n');
  expectStored(await review('gate1+2'), [code], { [code]: Buffer.from(stored) });
  if (existsSync(join(cwd, code))) {
    git('add', '--', 'App/' + code);
    expect(git('show', ':App/' + code).toString()).toBe(stored);
  }
});

test.each<[string, Files, Readonly<Record<string, string>>, string]>([
  ['an unrelated root macro', { '.gitattributes': '[attr]generated -diff\n*.ts text\n' }, {}, 'v1\n'],
  ['an unrelated root macro and an edit', { '.gitattributes': '[attr]generated -diff\n*.ts text\n' }, {}, 'v2\r\n'],
  ['a repository-wide rule anchored to the recorded path', { '.git/info/attributes': 'App/src/*.ts text\n' }, {}, 'v2\r\n'],
  ['a relative core.attributesFile anchored to the recorded path',
    { 'shared/rules': 'App/src/*.ts text\n' }, { 'core.attributesFile': 'shared/rules' }, 'v2\r\n'],
])('accepts a renamed workspace under %s', async (_, files, config, content) => {
  const { root, git, commit, review } = await repository({ [featurePath]: feature(code), [code]: 'v1\n' }, 'App');
  await put(root, files);
  for (const [name, value] of Object.entries(config)) git('config', name, value);
  commit();
  await move(root, 'App', 'app');
  const cwd = join(root, 'app');
  await put(cwd, { [code]: content });
  const stored = content.replace('\r\n', '\n');
  expectStored(await review('gate1+2', cwd), [code], { [code]: Buffer.from(stored) });
  if (existsSync(join(root, 'App', code))) {
    git('add', '--', 'App/' + code);
    expect(git('show', ':App/' + code).toString()).toBe(stored);
  }
});

test('refuses a renamed workspace when its top directory belongs to another repository', async () => {
  const { root, cwd, git, review } = await repository({ [featurePath]: feature(code), [code]: 'v1\n' }, 'inner/App');
  const inner = join(root, 'inner');
  git('init', '--bare', '--template=', '-q', inner);
  for (const [name, value] of [
    ['core.bare', 'false'], ['core.worktree', '..'], ['core.ignorecase', 'true'], ['core.autocrlf', 'false'],
  ] as const) git('--git-dir=' + inner, 'config', name, value);
  git('-C', cwd, 'add', '--', '.');
  git('-C', cwd, 'commit', '-qm', 'fixture');
  issued(await review('gate1+2'), [code]);

  await move(inner, 'App', 'app');
  const renamed = join(inner, 'app');
  expect(git('-C', renamed, 'rev-parse', '--show-toplevel')).toStrictEqual(git('rev-parse', '--show-toplevel'));
  expect(git('-C', renamed, 'rev-parse', '--absolute-git-dir')).not.toStrictEqual(git('rev-parse', '--absolute-git-dir'));
  refused(await review('gate1+2', renamed), 'code_unavailable');
});

test.each(['link', 'link/app'])('matches git add when settings depend on the shell directory %s', async shell => {
  const { home, root, git, env, commit } = await repository({ [featurePath]: feature(code), [code]: 'v1\n' }, 'App');
  await put(root, { '.gitattributes': '[attr]generated -diff\n' });
  commit();
  await move(root, 'App', 'app');
  const cwd = join(root, 'app');
  await put(cwd, { [code]: 'v2\r\n' });
  await symlink(root, join(home, 'link'), 'junction');
  const portable = home.replaceAll('\\', '/');
  await put(home, {
    '.gitconfig': `[includeIf "gitdir:${portable}/link/"]\n\tpath = ${portable}/included\n`,
    included: '[core]\n\tautocrlf = true\n',
  });
  git('config', '--unset', 'core.autocrlf');
  const inShell = { ...env, PWD: join(home, shell) };
  const input = await readReviewInput(await openArtifactReader(cwd), { cwd, env: inShell, featureId: plan.featureId, gate: 'gate1+2' });
  const added = 'src/added.ts';
  await put(cwd, { [added]: 'v2\r\n' });
  execFileSync('git', ['add', '--', added], { cwd, env: inShell, stdio: 'ignore' });
  const stored = git('show', ':App/' + added);
  if (process.platform !== 'win32') expect(stored.toString()).toBe(shell === 'link' ? 'v2\n' : 'v2\r\n');
  expectStored(calculateReview(input, now), [code], { [code]: stored });
});
