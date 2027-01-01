import { existsSync } from 'node:fs';
import { chmod, link, lstat, rename, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { calculateReview, openArtifactReader, readReviewInput, type ReviewResult } from '../src/index.ts';
import { featureText, now, plan, project } from './gate-fixtures.ts';
import { git, gitEnvironment, repositoryWith } from './git.ts';
import { put } from './workspace.ts';

const feature = 'qa/features/order.yaml';
const keep = 'src/keep.ts';

async function workspace(path = '.') {
  const root = await repositoryWith({});
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, path);
  const env = { ...gitEnvironment(root), GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1' };
  git(root, 'config', 'core.symlinks', 'true');
  git(root, 'config', 'core.ignorecase', 'true');
  await put(cwd, { 'qa/project.yaml': JSON.stringify(project), [keep]: 'keep' });
  const watch = (...watchPaths: string[]) =>
    put(cwd, { [feature]: JSON.stringify({ ...JSON.parse(featureText), watchPaths }) });
  async function review(gate: 'gate1' | 'gate1+2' = 'gate1+2') {
    const reader = await openArtifactReader(cwd);
    return calculateReview(await readReviewInput(reader, { cwd, env, featureId: plan.featureId, gate }), now);
  }
  return { root, cwd, watch, review };
}

function available(result: ReviewResult, matches = [keep]) {
  expect.soft(result.watch).toMatchObject({ ok: true, matches });
  expect.soft(result.reviewHash).toMatch(/^[0-9a-f]{64}$/);
}

function unavailable(result: ReviewResult) {
  expect.soft(result.watch).toMatchObject({ ok: false, reason: 'code_unavailable' });
  expect.soft(result.reviewHash).toBeUndefined();
}

test.each(['unstaged', 'staged', 'committed'])('distinguishes %s entries inside and outside the watch', async phase => {
  const { root, watch, review } = await workspace();
  await put(root, { 'src/dir/a.ts': 'a', 'src/other.ts': 'other' });
  await symlink('keep.ts', join(root, 'src/valid'), 'file');
  await symlink('missing', join(root, 'src/broken'), 'file');
  await symlink('loop', join(root, 'src/loop'), 'file');
  await symlink('dir', join(root, 'src/alias'), 'dir');
  if (phase !== 'unstaged') git(root, 'add', '--', 'src');
  if (phase === 'committed') git(root, 'commit', '-qm', 'entries');

  await watch(keep);
  available(await review());
  await watch('src/dir/**', 'src/other.ts');
  available(await review(), ['src/dir/a.ts', 'src/other.ts']);
  for (const pattern of ['src/valid', 'src/broken', 'src/loop', 'src/alias/a.ts']) {
    await watch(pattern);
    unavailable(await review());
  }
});

test('uses the tracked link name rather than the target name after a case-only rename', async () => {
  const { root, watch, review } = await workspace();
  await watch(keep);
  await symlink('keep.ts', join(root, 'src/Note.txt'), 'file');
  git(root, 'add', '--all');
  git(root, 'commit', '-qm', 'notes');
  const before = await review();
  available(before);
  await rename(join(root, 'src/Note.txt'), join(root, 'temp'));
  await rename(join(root, 'temp'), join(root, 'src/note.txt'));
  const after = await review();
  available(after);
  expect.soft(after.reviewHash).toBe(before.reviewHash);
});

test('does not mistake a broken link for deletion of its watched alias', async () => {
  const { root, watch, review } = await workspace();
  git(root, 'config', 'core.ignorecase', 'false');
  await put(root, { 'src/Foo.ts': 'old' });
  await watch('src/Foo.ts');
  git(root, 'add', '--all');
  git(root, 'commit', '-qm', 'tracked file');
  const aliased = existsSync(join(root, 'src/foo.ts'));
  await rm(join(root, 'src/Foo.ts'));
  available(await review(), []);
  await symlink('missing', join(root, 'src/foo.ts'), 'file');
  const result = await review();
  if (aliased) unavailable(result);
  else available(result, []);
});

test('ignores a cyclic link replacing an unrelated tracked file under another spelling', async () => {
  const { root, watch, review } = await workspace();
  await put(root, { 'src/loop.ts': 'old' });
  await watch(keep);
  git(root, 'add', '--all');
  git(root, 'commit', '-qm', 'unrelated file');
  await rm(join(root, 'src/loop.ts'));
  await symlink('LOOP.ts', join(root, 'src/LOOP.ts'), 'file');
  available(await review());
});

test.each([
  ['DIR', 'dir'], ['DIR', 'notdir'], ['dir', 'notdir'],
] as const)('does not resolve a watched directory %s through a link to %s', async (name, target) => {
  const { root, watch, review } = await workspace();
  await put(root, { 'src/dir/a.ts': 'old', ['other/' + target]: 'other' });
  await watch('src/dir/**');
  git(root, 'add', '--all');
  git(root, 'commit', '-qm', 'tracked directory');
  const replacement = 'src/' + name;
  const aliased = existsSync(join(root, replacement));
  await rm(join(root, 'src/dir'), { recursive: true });
  await symlink('../other/' + target, join(root, replacement), 'file');
  const result = await review();
  if (aliased) unavailable(result);
  else available(result, []);
  git(root, 'rm', '-qr', '--cached', '--', 'src/dir');
  git(root, 'add', '--', replacement);
  available(await review(), []);
});

test.each(['app', 'app/sub'])('excludes sibling links at any depth when locating %s', async path => {
  const { root, watch, review } = await workspace(path);
  await watch(keep);
  await put(root, { [path.replace('app', 'docs') + '/help.md']: 'docs' });
  git(root, 'add', '--all');
  git(root, 'commit', '-qm', 'siblings');
  await watch('src/new.ts');
  await rename(join(root, 'docs'), join(root, 'documentation'));
  await symlink('app', join(root, 'docs'), 'dir');
  for (const phase of ['unstaged', 'staged', 'committed']) {
    if (phase === 'staged') git(root, 'add', '--', 'docs', 'documentation');
    if (phase === 'committed') git(root, 'commit', '-qm', 'linked sibling');
    expect.soft((await review('gate1')).diagnostics, phase).toStrictEqual([]);
    const result = await review();
    available(result);
    expect.soft(result.watch, phase).toMatchObject({ baseline: { previousPaths: [keep] } });
  }
});

test('stops at an unrelated sibling before examining its inaccessible descendants', async () => {
  const { root, review, watch } = await workspace('app/sub');
  await watch(keep);
  await put(root, { 'docs/sub/readme': 'unrelated' });
  git(root, 'add', '--all');
  git(root, 'commit', '-qm', 'siblings');
  const before = await review();
  const docs = join(root, 'docs');
  await chmod(docs, 0);
  try {
    // Windows と root では chmod 0 でも読める。それ以外では、読めない状態を作れたことを確かめる。
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      await expect(lstat(join(docs, 'sub'))).rejects.toMatchObject({ code: 'EACCES' });
    }
    expect((await review('gate1')).reviewHash).toBeDefined();
    expect(await review()).toStrictEqual(before);
  } finally {
    await chmod(docs, 0o755);
  }
});

test.each(['true', 'false'])('separates hard links from a case alias with ignorecase=%s', async fold => {
  const { root, review, watch } = await workspace();
  await watch(keep);
  git(root, 'config', 'core.ignorecase', fold);
  await link(join(root, keep), join(root, 'src/Other.txt'));
  git(root, 'add', '--all');
  git(root, 'commit', '-qm', 'hard links');
  const before = await review();
  available(before);
  await rename(join(root, 'src/Other.txt'), join(root, 'temp'));
  await rename(join(root, 'temp'), join(root, 'src/other.txt'));
  const ambiguous = fold === 'false' && existsSync(join(root, 'src/Other.txt'));
  if (ambiguous) unavailable(await review());
  else expect(await review()).toStrictEqual(before);
  await put(root, { 'src/other.txt': 'changes both names' });
  const changed = await review();
  if (ambiguous) {
    unavailable(changed);
    git(root, 'update-index', '--force-remove', 'src/Other.txt');
  } else {
    available(changed);
    expect(changed.reviewHash).not.toBe(before.reviewHash);
  }
  git(root, 'add', '-A');
  const staged = await review();
  available(staged);
  expect(staged.reviewHash).not.toBe(before.reviewHash);
  if (!ambiguous) expect(staged).toStrictEqual(changed);
});

test('keeps a precomposed hard link distinct from its separately watched sibling', async () => {
  const { root, review, watch } = await workspace();
  await watch(keep);
  git(root, 'config', 'core.precomposeunicode', 'true');
  await link(join(root, keep), join(root, 'src/タグ.ts'.normalize('NFD')));
  git(root, 'add', '--all');
  git(root, 'commit', '-qm', 'two entries');
  expect(git(root, 'status', '--short')).toBe('');
  available(await review());
});

test('keeps exact hard-link names distinct even if uppercasing makes them equal', async () => {
  const { root, review, watch } = await workspace();
  await watch('src/i.ts');
  await link(join(root, keep), join(root, 'src/i.ts'));
  const dotless = join(root, 'src/ı.ts');
  if (!existsSync(dotless)) await link(join(root, keep), dotless);
  git(root, 'add', '--all');
  available(await review(), ['src/i.ts']);
});

test('considers every index alias of one entry even if only the first name is watched', async () => {
  const { root, review, watch } = await workspace();
  git(root, 'config', 'core.ignorecase', 'false');
  await watch('src/ONE.ts');
  await put(root, { 'src/one.ts': 'one' });
  git(root, 'add', '--', keep);
  const oid = git(root, 'rev-parse', ':' + keep).trim();
  for (const name of ['ONE', 'One']) {
    git(root, 'update-index', '--add', '--cacheinfo', '100644,' + oid + ',src/' + name + '.ts');
  }
  if (existsSync(join(root, 'src/ONE.ts'))) unavailable(await review());
  else available(await review(), []);
  await watch(keep);
  available(await review());
});

test('does not count an old sibling blob as a second tree at the workspace path', async () => {
  const { root, review, watch } = await workspace('app');
  await watch(keep);
  git(root, 'config', 'core.ignorecase', 'false');
  git(root, 'add', '--all');
  const oid = git(root, 'rev-parse', ':app/' + keep).trim();
  git(root, 'update-index', '--add', '--cacheinfo', '120000,' + oid + ',APP');
  git(root, 'commit', '-qm', 'sibling link');
  git(root, 'update-index', '--force-remove', 'APP');
  await watch('src/new.ts');
  const result = await review();
  available(result);
  expect(result.watch).toMatchObject({ baseline: { previousPaths: [keep] } });
});

test.each([
  ['Iß.ts', 'Iẞ.ts', 'ıss.ts', true, false],
  ['I.ts', 'i.ts', 'ı.ts', false, true],
  ['Straße.ts', 'Straẞe.ts', 'note.ts', false, false],
] as const)('uses the filesystem spelling for a hard link renamed from %s to %s', async (from, to, sibling, watched, gitEquivalent) => {
  const { root, review, watch } = await workspace();
  git(root, 'config', 'core.precomposeunicode', 'true');
  const original = 'src/' + from;
  const renamed = 'src/' + to;
  await put(root, { [original]: 'source' });
  const other = existsSync(join(root, 'src', sibling)) ? 'src/other.ts' : 'src/' + sibling;
  await link(join(root, original), join(root, other));
  const alias = existsSync(join(root, renamed));
  await watch(watched ? renamed : other);
  git(root, 'add', '--all');
  git(root, 'commit', '-qm', 'hard links');
  const before = await review();
  available(before, watched ? [] : [other]);
  await rename(join(root, original), join(root, 'temp'));
  await rename(join(root, 'temp'), join(root, renamed));
  for (const phase of ['unstaged', 'staged', 'committed']) {
    if (phase === 'staged') git(root, 'add', '--all');
    if (phase === 'committed') git(root, 'commit', '--allow-empty', '-qm', phase);
    const result = await review();
    if (alias && !gitEquivalent) unavailable(result);
    else if (watched) available(result, [renamed]);
    else expect.soft(result, phase).toStrictEqual(before);
  }
});

test('uses the watched Git name after renaming both hard links', async () => {
  const { root, review, watch } = await workspace();
  await watch(keep);
  await link(join(root, keep), join(root, 'src/Straße.ts'));
  git(root, 'add', '--all');
  git(root, 'commit', '-qm', 'linked sources');
  const before = await review();
  available(before);
  const aliased = existsSync(join(root, 'src/Straẞe.ts'));
  for (const [from, to] of [['Straße.ts', 'Straẞe.ts'], ['keep.ts', 'Keep.ts']] as const) {
    await rename(join(root, 'src', from), join(root, 'temp'));
    await rename(join(root, 'temp'), join(root, 'src', to));
  }
  for (const phase of ['unstaged', 'staged', 'committed']) {
    if (phase === 'staged') git(root, 'add', '--all');
    if (phase === 'committed') git(root, 'commit', '--allow-empty', '-qm', phase);
    const result = await review();
    if (aliased) {
      unavailable(result);
      continue;
    }
    // 大小文字を区別する環境では、git add -A で旧名の削除だけがステージされることがある。
    const tracked = git(root, 'ls-files', '-z', '--', 'src').split('\0');
    if (tracked.includes(keep)) {
      available(result);
      expect(result.reviewHash).toBe(before.reviewHash);
    } else {
      available(result, []);
      expect(result.reviewHash).not.toBe(before.reviewHash);
    }
  }
});

test('counts only non-ignored or tracked candidates of an unrelated hard link', async () => {
  const { root, review, watch } = await workspace();
  git(root, 'config', 'core.ignorecase', 'false');
  await watch('src/*.ts');
  await put(root, { 'src/Other.txt': 'linked', '.gitignore': '/src/ignored.ts\n' });
  git(root, 'add', '--all');
  git(root, 'commit', '-qm', 'other source');
  const aliased = existsSync(join(root, 'src/other.txt'));
  await rename(join(root, 'src/Other.txt'), join(root, 'temp'));
  await rename(join(root, 'temp'), join(root, 'src/other.txt'));
  const before = await review();
  available(before);
  await link(join(root, 'src/other.txt'), join(root, 'src/ignored.ts'));
  expect.soft(await review()).toStrictEqual(before);
  git(root, 'add', '-f', '--', 'src/ignored.ts');
  const tracked = await review();
  if (aliased) unavailable(tracked);
  else available(tracked, ['src/ignored.ts', keep]);
});

test.each([
  ['true', 'Ö.md', 'ö.md'],
  ['false', 'Note.txt', 'note.txt'],
])('resolves a nonmatching renamed link before applying a recursive glob with ignorecase=%s', async (fold, from, to) => {
  const { root, review, watch } = await workspace();
  git(root, 'config', 'core.ignorecase', fold);
  await watch('src/**/*.ts');
  await put(root, { 'src/doc.md': 'notes' });
  await symlink('doc.md', join(root, 'src', from), 'file');
  git(root, 'add', '--all');
  git(root, 'commit', '-qm', 'nonmatching link');
  const before = await review();
  available(before);
  await rename(join(root, 'src', from), join(root, 'temp'));
  const linkPath = join(root, 'src', to);
  await rename(join(root, 'temp'), linkPath);
  expect.soft(await review()).toStrictEqual(before);
  await watch('src/' + to);
  unavailable(await review());
  await watch('src/**/*.ts');
  await rm(join(root, 'src/doc.md'));
  unavailable(await review());
});
