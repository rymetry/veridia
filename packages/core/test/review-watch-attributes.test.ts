import { execFileSync } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { calculateReview, openArtifactReader, readReviewInput, reviewWatchPaths } from '../src/index.ts';
import { featureText, now, plan } from './gate-fixtures.ts';
import { feature, featurePath, issued, review, workspace } from './review-watch-fixtures.ts';
import { everything, put } from './workspace.ts';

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

test.each(['sparse', 'missing'])('refuses omitted ancestor attributes when the attributes file is %s and accepts after restoration', async kind => {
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

  await put(cwd, { [code]: 'new\r\n' });
  const omitted = await review(cwd, env);
  expect(omitted.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  expect(omitted).not.toHaveProperty('reviewHash');

  if (kind === 'sparse') git('sparse-checkout', 'add', '/.gitattributes');
  else git('checkout', '--', '.gitattributes');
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

test('distinguishes an unexpanded project file from an ordinary missing project', async () => {
  const { cwd, env, git, init, commit } = await workspace();
  init();
  commit();
  git('sparse-checkout', 'set', '--no-cone', '/qa/features/');
  const result = await review(cwd, env);
  expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'unexpected_file', path: 'qa/project.yaml' }));
  expect(result).not.toHaveProperty('reviewHash');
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
