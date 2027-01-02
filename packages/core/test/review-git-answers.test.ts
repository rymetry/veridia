import type { ExecFileOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { expect, onTestFinished, test, vi } from 'vitest';
import { calculateReview, openArtifactReader, readReviewInput } from '../src/index.ts';
import * as fileOps from '../src/file-ops.ts';
import { approval, watched } from './gate-approval-fixtures.ts';
import { featureText, now, plan, project } from './gate-fixtures.ts';
import { workspaceWith } from './workspace.ts';

type Answer = readonly [code: number, stdout: string, stderr?: string];
const respond = vi.hoisted(() => vi.fn<(args: readonly string[], options: ExecFileOptions) => Answer>());
/** 返した Promise が解決するまで、その問いの答えを遅らせる。 */
const hold = vi.hoisted(() => vi.fn<(args: readonly string[]) => Promise<void> | undefined>());
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFile(_file: string, args: readonly string[], options: ExecFileOptions, done: (error: unknown, stdout: Buffer, stderr: Buffer) => void) {
    const [code, text, stderr = ''] = respond(args, options);
    const answer = () => done(code ? { code } : null, Buffer.from(text), Buffer.from(stderr));
    const held = hold(args);
    if (held) void held.then(answer);
    else answer();
    return {};
  },
}));

const head = '1'.repeat(64);
const id = 'a'.repeat(64);
const qa = '2'.repeat(64);
const features = '3'.repeat(64);
const path = 'src/new.ts';
const branch = 'refs/heads/first';
const entry = (name: string, mode = '100644 blob', oid = id) => mode + ' ' + oid + '\t' + name + '\0';
const source = 'code\r\n';
const blob = createHash('sha256').update('blob 5\0code\n').digest('hex');
const answers: Record<string, Answer> = {
  '--is-inside-work-tree': [0, 'true\nROOT\n\n'],
  'HEAD': [0, head + '\n'],
  'symbolic-ref': [0, branch + '\n'],
  'show-ref': [1, ''],
  'ls-tree': [0, entry('qa', '040000 tree', qa)],
  [qa]: [0, entry('features', '040000 tree', features)],
  [features]: [0, entry('order.yaml')],
  'cat-file': [0, featureText],
  'check-ignore': [1, ''],
  'check-attr': [0, path + '\0filter\0unset\0' + path + '\0working-tree-encoding\0utf-8\0'],
  'core.ignorecase': [1, ''],
  'core.precomposeunicode': [1, ''],
  config: [1, ''],
  'hash-object': [0, blob + '\n'],
  ':(top,glob)**/.gitattributes': [0, ''],
  '--stage': [0, 'H 100644 ' + id + ' 0\t' + path + '\0'],
  '--eol': [0, 'i/lf    w/crlf  attr/                 \t' + path + '\0'],
  'ls-files': [0, '0 lf \t' + path + '\0'],
};

async function probe(changes: Record<string, Answer>, approved = false, files: Record<string, string> = { [path]: source }) {
  const prior = approval(watched(['src/*.ts']), 'gate1+2', 1);
  const cwd = await workspaceWith({
    '.git/HEAD': 'ref: ' + branch,
    'qa/project.yaml': JSON.stringify(project), 'qa/features/order.yaml': featureText,
    ...files,
    ...(approved && { [`qa/decisions/${prior.id}.yaml`]: JSON.stringify(prior) }),
  });
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  respond.mockReset().mockImplementation(args => {
    const command = [qa, features, ...Object.keys(answers)].find(key => args.includes(key) && !(key === 'HEAD' && args.includes('symbolic-ref')));
    if (!command) return [128, ''];
    const pinned = args.includes('--attr-source=HEAD') && changes['pinned-' + command];
    const [code, output, stderr] = pinned || changes[command] || answers[command]!;
    return [code, output.replace('ROOT', cwd).replaceAll('ASKED', args.at(-1)!), stderr];
  });
  const env = { PATH: join(cwd, 'bin'), GIT_DIR: 'foreign', GIT_INDEX_FILE: 'foreign' };
  const input = await readReviewInput(await openArtifactReader(cwd), { cwd, env, gate: 'gate1+2', featureId: plan.featureId });
  return { input, result: calculateReview(input, now), commands: respond.mock.calls.map(([args]) => args) };
}

test('requests literal read-only Git operations and converts SHA-256 content without using the index as input', async () => {
  const { input, result, commands } = await probe({});
  expect(result.reviewHash).toBeDefined();
  expect(input.snapshot?.watch.files).toStrictEqual([{ path, bytes: Buffer.from('code\n') }]);
  for (const [args, options] of respond.mock.calls) {
    expect(args.slice(0, 5)).toStrictEqual([
      '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'advice.sparseIndexExpanded=false',
    ]);
    expect(options.env).toStrictEqual({ PATH: expect.any(String), GIT_NO_LAZY_FETCH: '1' });
    expect(options.encoding).toBe('buffer');
    expect(options.shell).toBeFalsy();
    expect(args).not.toContain('-w');
  }
  const query = (name: string) => commands.find(args => args.includes(name))?.slice(-2);
  expect(query('ls-tree')).toStrictEqual([head, '--']);
  const conversions = commands.filter(args => args.includes('check-attr') || args.includes('hash-object'));
  expect(conversions.map(args => args.slice(5))).toStrictEqual([
    ['check-attr', '-z', '--all', '--', path],
    ['hash-object', '--', path],
  ]);
  expect(commands.findLast(args => args.includes('ls-files'))?.slice(-2)).toStrictEqual(['--', ':(top,literal)' + path]);
  expect(commands.find(args => args.includes(':(top,glob)**/.gitattributes'))?.slice(5)).toStrictEqual([
    'ls-files', '--full-name', '-z', '--', ':(top,glob)**/.gitattributes',
  ]);
  expect(commands.flat()).not.toContain('--attr-source=HEAD');
  expect(commands.flat()).not.toContain('--eol');
  expect(commands.find(args => args.includes('ls-tree'))).toContain('--full-tree');
  expect(commands.find(args => args.includes('--get-regexp'))).toEqual(expect.arrayContaining([
    '--name-only', '--get-regexp', '^filter\\.unset\\.',
  ]));
});

test('confirms the symbolic branch is absent and does not read HEAD paths for an established baseline', async () => {
  const unborn = await probe({ HEAD: [1, ''] });
  expect(unborn.input.snapshot?.watch.environment).toStrictEqual({ kind: 'unborn' });
  expect(unborn.commands.find(args => args.includes('symbolic-ref'))?.slice(-3)).toStrictEqual(['symbolic-ref', '-q', 'HEAD']);
  expect(unborn.commands.find(args => args.includes('show-ref'))?.slice(-4)).toStrictEqual(['show-ref', '--verify', '--quiet', branch]);
  const confirmed = await probe({}, true);
  expect(confirmed.result.watch).toMatchObject({ ok: true, baseline: { previousPaths: ['src/*.ts'] } });
  expect(confirmed.commands.flat()).not.toContain('ls-tree');
});

test.each<[string, Record<string, Answer>]>([
  ['outside working tree', { '--is-inside-work-tree': [0, 'false\nROOT\n\n'] }],
  ['missing worktree', { '--is-inside-work-tree': [0, 'true\n\n\n'] }],
  ['truncated location', { '--is-inside-work-tree': [0, 'true\nROOT\n'] }],
  ['failed discovery', { '--is-inside-work-tree': [128, 'true\n'] }],
  ['invalid HEAD prefix', { HEAD: [0, 'ref ' + head] }],
  ['invalid HEAD suffix', { HEAD: [0, head + '!'] }],
  ['non-hex object name', { HEAD: [0, 'z'.repeat(64)] }],
  ['failed revision lookup', { HEAD: [128, head] }],
  ['failed symbolic lookup', { HEAD: [1, ''], 'symbolic-ref': [128, branch] }],
  ['non-branch symbolic name', { HEAD: [1, ''], 'symbolic-ref': [0, 'refs/tags/first'] }],
  ['branch exists', { HEAD: [1, ''], 'show-ref': [0, ''] }],
  ['broken reference', { HEAD: [1, ''], 'show-ref': [128, ''] }],
])('never treats %s as a new workspace', async (_, changes) => {
  const { result } = await probe(changes);
  expect(result.watch).toStrictEqual({ ok: false, reason: 'environment_unknown' });
  expect(result).not.toHaveProperty('reviewHash');
});

test.each<[string, Record<string, Answer>]>([
  ['case collision', { 'core.ignorecase': [0, 'true\n'],
    'ls-tree': [0, entry('QA', '040000 tree', qa) + entry('qa', '040000 tree', qa)] }],
  ['features is a file', { [qa]: [0, entry('features', '100644 blob', features)] }],
  ['missing tree', { [qa]: [128, ''] }],
  ['missing features', { [features]: [128, ''] }],
  ['missing name', { 'ls-tree': [0, entry('')] }],
  ['truncated output', { [features]: [0, 'partial'] }],
  ['missing object id', { [features]: [0, '100644 blob\torder.yaml\0'] }],
  ['missing feature id', { 'cat-file': [0, 'schemaVersion: 1'] }],
  ['non-mapping document', { 'cat-file': [0, 'null'] }],
  ['unidentifiable feature', { 'cat-file': [0, 'featureId: order'] }],
  ['case-only ID mismatch', { 'cat-file': [0, featureText.replace('FEAT-order', 'FEAT-Order')] }],
  ['invalid YAML', { 'cat-file': [0, 'featureId: ['] }],
])('refuses an ambiguous or unreadable old feature tree (%s)', async (_, changes) => {
  const { result } = await probe(changes);
  expect(result.watch).toStrictEqual({ ok: false, reason: 'paths_unknown' });
  expect(result).not.toHaveProperty('reviewHash');
});

test.each([
  entry('order.yaml', '120000 blob'), entry('aux.yaml'), entry('wrong.txt'), entry('order.yaml\nother'),
  entry('a.yaml') + entry('b.yaml'), entry('order\t.yaml'),
])('refuses ambiguous or malformed previous definitions %j', async tree => {
  const { result } = await probe({ [features]: [0, tree] });
  expect(result.watch).toStrictEqual({ ok: false, reason: 'paths_unknown' });
  expect(result).not.toHaveProperty('reviewHash');
});

test.each<Record<string, Answer>>([
  { 'ls-tree': [0, entry('qa')] }, { [qa]: [0, entry('features-old')] },
])('starts with an empty scope if HEAD has no managed directory (%j)', async answers => {
  await expect(probe(answers)).resolves.toMatchObject({
    result: { watch: { ok: true, baseline: { previousPaths: [] } } },
  });
});

test.each<[string, Answer, 'code_unavailable' | 'paths_unknown']>([
  [':(top,glob)**/.gitattributes', [128, ''], 'code_unavailable'],
  ['check-attr', [128, ''], 'code_unavailable'], ['config', [128, ''], 'code_unavailable'],
  ['hash-object', [128, blob], 'code_unavailable'], ['hash-object', [0, id], 'code_unavailable'],
  ['ls-files', [128, ''], 'code_unavailable'],
  ['core.ignorecase', [128, ''], 'paths_unknown'], ['core.precomposeunicode', [128, ''], 'paths_unknown'],
])('denies approval if %s with %j cannot establish the stored bytes', async (name, answer, reason) => {
  const { result, commands } = await probe({ [name]: answer });
  expect(result.watch).toStrictEqual({ ok: false, reason });
  expect(result).not.toHaveProperty('reviewHash');
  if (name === 'check-attr' || name === 'config') expect(commands.flat()).not.toContain('hash-object');
});

test.each([
  'truncated', 'elsewhere\0filter\0custom\0', path + '\0filter\0unspecified\0',
  path + '\0working-tree-encoding\0unknown\0',
])('stops before conversion for an unsafe attribute response %j', async output => {
  const { result, commands } = await probe({ 'check-attr': [0, output] });
  expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  expect(commands.flat()).not.toContain('hash-object');
  expect(result).not.toHaveProperty('reviewHash');
});

test.each([
  ['mixed text=auto eol=lf\n', source], ['crlf text=auto eol=crlf\n', source], ['crlf text=auto\n', source],
  ['crlf \n', source], ['crlf text\n', 'code\n'], ['lf text=auto\n', 'code\n'],
])('respects existing line endings only in automatic mode (%j)', async (output, text) => {
  const { input } = await probe({ 'ls-files': [0, '0 ' + output!.slice(0, -1) + '\t' + path + '\0'] });
  expect(input.snapshot?.watch.files).toStrictEqual([{ path, bytes: Buffer.from(text!) }]);
});

test('does not infer automatic EOL handling from a prefix of an unknown attribute', async () => {
  const { result } = await probe({ 'ls-files': [0, '0 crlf text=auto eol=other\t' + path + '\0'] });
  expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  expect(result).not.toHaveProperty('reviewHash');
});

test('leaves multiple index stages unresolved and keeps code out of an unknown environment', async () => {
  const unmerged = await probe({ 'ls-files': [0, '2 crlf \t' + path + '\0' + '3 lf \t' + path + '\0'] });
  expect(unmerged.result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  const uncertain = await probe({ HEAD: [128, ''] });
  expect(uncertain.input.snapshot?.watch.files).toBe('unavailable');
  expect(uncertain.commands.flat()).not.toContain('check-attr');
});

test.each(['false', 'true'])(
  'reads the whole index before narrowing the line-ending lookup to one file (%s)', async value => {
    const { commands, result } = await probe({
      '--stage': [0, 'H 100644 ' + id + ' 0\tApp/' + path + '\0S 100644 ' + id + ' 0\tOther/src/skip.ts\0'],
      'ls-files': [0, '0 lf \tApp/' + path + '\0'],
      HEAD: [1, ''], '--is-inside-work-tree': [0, 'true\nROOT\nApp/\n'], 'core.ignorecase': [0, value + '\n'],
    });
    expect(result.watch).toMatchObject({ ok: true, matches: [path] });
    expect(commands.find(args => args.includes('core.ignorecase'))?.slice(-3)).toStrictEqual([
      'config', '--type=bool', 'core.ignorecase',
    ]);
    expect(commands.find(args => args.includes('--stage'))?.at(-1)).toBe(':(top,literal)');
    expect(commands.findLast(args => args.includes('ls-files'))?.at(-1)).toBe(':(top,literal)App/' + path);
  },
);

test('needs no conversion attributes for zero matches', async () => {
  const { result, commands } = await probe({ ':(top,glob)**/.gitattributes': [128, ''] }, false, {});
  expect(result.reviewHash).toBeDefined();
  expect(result.watch).toMatchObject({ ok: true, matches: [] });
  expect(commands.flat()).toContain('--stage');
  expect(commands.flat()).not.toContain(':(top,glob)**/.gitattributes');
});

test('retains sparse records under a tracked case variant of the workspace prefix', async () => {
  const { result } = await probe({
    '--is-inside-work-tree': [0, 'true\nROOT\nApp/\n'], HEAD: [1, ''],
    'core.ignorecase': [0, 'true\n'],
    '--stage': [0, 'S 100644 ' + id + ' 0\tapp/src/omitted.ts\0'],
  });
  expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  expect(result).not.toHaveProperty('reviewHash');
});

test('uses one verified attribute source for conversion and the line-ending lookup', async () => {
  const sparse: Record<string, Answer> = { ':(top,glob)**/.gitattributes': [0, '.gitattributes\0src/.gitattributes\0'] };
  const checkedOut = { [path]: source, '.gitattributes': '' };
  const { commands, result } = await probe(sparse, false, checkedOut);
  expect(result.reviewHash).toBeDefined();
  const eolPaths = ['--', ':(top,literal)' + path, ':(top,literal).gitattributes', ':(top,literal)src/.gitattributes'];
  expect(commands.filter(args => args.includes('--eol')).map(args => args.slice(-4))).toStrictEqual([eolPaths, eolPaths]);
  const conversions = commands.filter(args => args.includes('check-attr') || args.includes('hash-object'))
    .map(args => args.slice(5));
  // 2つの check-attr は独立した問いなので、始まる順は問わない。
  expect([...conversions.slice(0, 2).toSorted(), ...conversions.slice(2)]).toStrictEqual([
    ['--attr-source=HEAD', 'check-attr', '-z', '--all', '--', path],
    ['check-attr', '-z', '--all', '--', path],
    ['--attr-source=HEAD', 'hash-object', '--', path],
  ]);
  expect(commands.findLast(args => args.includes('ls-files'))).toContain('--attr-source=HEAD');
  const complete = await probe(sparse, false, { ...checkedOut, 'src/.gitattributes': '' });
  expect(complete.result.reviewHash).toBe(result.reviewHash);
  expect(complete.commands.flat()).not.toContain('--attr-source=HEAD');
  const failure = await probe({ ...sparse, 'pinned-check-attr': [128, answers['check-attr']![1]] });
  expect(failure.result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  expect(failure.commands.flat()).not.toContain('hash-object');

  const eolCases: Record<string, Answer>[] = [
    { 'pinned---eol': [0, 'i/lf    w/crlf  attr/-text            \t' + path + '\0'] },
    { 'pinned---eol': [128, ''] },
    { '--eol': [0, 'i/lf    w/crlf  attr/                 \t' + path] },
    { '--eol': [0, ''] },
    { '--eol': [0, ('i/lf    w/crlf  attr/                 \t' + path + '\0').repeat(2)] },
    { '--eol': [0, 'i/lf    w/crlf  missing               \t' + path + '\0'] },
    { '--eol': [0, 'unexpected ' + answers['--eol']![1]] },
  ];
  for (const broken of eolCases) {
    const refused = await probe({ ...sparse, ...broken }, false, checkedOut);
    expect(refused.result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
    expect(refused.commands.flat()).not.toContain('hash-object');
  }
});

test.each<[string, Record<string, Answer>, 'code_unavailable' | 'paths_unknown']>([
  ['attribute warning', { 'check-attr': [0, '', 'warning'] }, 'code_unavailable'],
  ['different attributes', {
    ':(top,glob)**/.gitattributes': [0, '.gitattributes\0src/.gitattributes\0'],
    'pinned-check-attr': [0, ''],
  }, 'code_unavailable'],
  ['truncated index', { '--stage': [0, 'H 100644 ' + id + ' 0\t' + path] }, 'paths_unknown'],
  ['index failure', { '--stage': [128, ''] }, 'paths_unknown'],
  ['submodule above the workspace', {
    HEAD: [1, ''], '--is-inside-work-tree': [0, 'true\nROOT\nApp/sub/\n'], 'core.ignorecase': [0, 'true\n'],
    '--stage': [0, 'H 160000 ' + id + ' 0\tapp\0'],
  }, 'paths_unknown'],
  ['missing mode', { '--stage': [0, 'H\t' + path + '\0'] }, 'paths_unknown'],
  ['missing tag', { '--stage': [0, ' 100644 ' + id + ' 0\t' + path + '\0'] }, 'paths_unknown'],
  ['missing path', { '--stage': [0, 'H 100644 ' + id + ' 0\t\0'] }, 'paths_unknown'],
])('refuses %s before conversion', async (_, changes, reason) => {
  const { result, commands } = await probe(changes);
  expect(result.watch).toStrictEqual({ ok: false, reason });
  expect(result).not.toHaveProperty('reviewHash');
  expect(commands.flat()).not.toContain('hash-object');
});

test.each(['2 lf \t' + path + '\0', '0 lf \t' + path, ('0 lf \t' + path + '\0').repeat(2)])(
  'refuses incomplete or ambiguous exact EOL metadata %j', async output => {
    expect((await probe({ 'ls-files': [0, output] })).result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  },
);

test.each(['src/new.ts', 'src/NEW.ts'])('refuses tracked case collisions with %s first', async first => {
  const other = first === path ? 'src/NEW.ts' : path;
  const entries = [first, other].map(name => 'H 100644 ' + id + ' 0\t' + name + '\0').join('');
  const { result } = await probe({ 'core.ignorecase': [0, 'true\n'], '--stage': [0, entries] });
  expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  expect(result).not.toHaveProperty('reviewHash');
});

test('does not read a working-tree file when its ignore status cannot be established', async () => {
  const { result, commands } = await probe({ '--stage': [0, ''], 'check-ignore': [128, ''] });
  expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  expect(commands.flat()).not.toContain('hash-object');
});

test('includes an ordinary untracked addition under the canonical tracked directory', async () => {
  const entry = 'H 100644 ' + id + ' 0\tsrc/other.ts\0';
  const { result, input, commands } = await probe({
    'core.ignorecase': [0, 'true\n'], '--stage': [0, entry], 'check-ignore': [1, ''],
    'check-attr': [0, ''], 'ls-files': [0, ''],
  }, false, { 'Src/new.ts': source });
  for (const command of ['check-attr', 'hash-object']) {
    expect(commands.find(args => args.includes(command))?.slice(-2)).toStrictEqual(['--', 'Src/new.ts']);
  }
  expect(result.watch).toMatchObject({ ok: true, matches: [path] });
  expect(input.snapshot?.watch.files).toStrictEqual([{ path, bytes: Buffer.from('code\n') }]);
});

test('checks sparse files only in the requested scope and never uses a QA entry as code', async () => {
  const hidden = ['qa/decisions/GATE12-absent.yaml', 'qa/features/old.yaml', 'qa/project.yaml', 'qa/generated/a.yaml',
    'qa/defects/BUG-hidden.yaml', 'qa/features-old/example.yaml', 'other/sub.ts', '.veridia/cache.sqlite'];
  const sparse = (items: readonly string[]) => items.map(name => 'S 100644 ' + id + ' 0\t' + name + '\0').join('');
  const withDecision = await probe({ '--stage': [0, sparse(hidden) + answers['--stage']![1]] });
  expect(withDecision.result.diagnostics.map(({ path }) => path)).toStrictEqual(hidden.slice(0, 2));
  expect(withDecision.result.watch).toStrictEqual({ ok: false, reason: 'paths_unknown' });
  expect(withDecision.input.snapshot?.watch.files).toBe('unavailable');
  expect(withDecision.commands.flat()).not.toContain('hash-object');
  expect(withDecision.result).not.toHaveProperty('reviewHash');
  const withoutDecision = await probe({ '--stage': [0, sparse(hidden.slice(1)) + answers['--stage']![1]] });
  expect(withoutDecision.result.diagnostics.map(({ path }) => path)).toStrictEqual(hidden.slice(1, 2));
  expect(withoutDecision.result.watch).toMatchObject({ ok: true, matches: [path] });
  expect(withoutDecision.result).not.toHaveProperty('reviewHash');
});

const otherRepository = '別の Git リポジトリにある正本は確認できません';
test.each([
  ['S', '100644', 0, 'Git の追跡対象が未展開です'], ['M', '100644', 2, 'Git の競合が未解決です'],
  ['H', '160000', 0, otherRepository], ['S', '160000', 0, otherRepository], ['M', '160000', 2, otherRepository],
] as const)(
  'checks every entry that listing a source directory would report (%s, mode %s)', async (tag, mode, stage, message) => {
    const listed = {
      'qa/decisions/GATE1-3.yml': 'qa/decisions/GATE1-3.yml', 'qa/features/old.txt': 'qa/features/old.txt',
      'qa/questions/nested/Q-a.yaml': 'qa/questions/nested', 'qa/exploratory/aux.md': 'qa/exploratory/aux.md',
      'qa/Project.yaml': 'qa/Project.yaml',
    };
    const ignored = [
      'qa/decisions/.gitkeep', 'qa/decisions/.old/GATE1-3.yaml', 'qa/decisions-old/GATE1-3.yml', 'qa/defects/BUG-a.yml',
      'qa/generated/briefs/a.txt', 'qa/notes.yml', 'qa/project.yml', 'qa/project.yaml.bak',
    ];
    const rows = [...Object.keys(listed), ...ignored].map(name => [tag, mode, id, stage].join(' ') + '\t' + name + '\0');
    const { result } = await probe({ '--stage': [0, rows.join('') + answers['--stage']![1]] });
    expect(result.diagnostics).toStrictEqual(Object.values(listed).map(name =>
      ({ code: 'unexpected_file', path: name, pointer: '', line: null, message })));
    expect(result).not.toHaveProperty('reviewHash');
  },
);

test('keeps distinct tracked spellings separate when core.ignorecase is off', async () => {
  // 大小文字を区別する環境で旧名だけが削除された状態を再現する。
  const identity = fileOps.entryIdentity;
  const lookup = vi.spyOn(fileOps, 'entryIdentity').mockImplementation(async name =>
    name.endsWith('NEW.ts') ? undefined : identity(name));
  onTestFinished(() => { lookup.mockRestore(); });
  const entries = ['src/NEW.ts', path].map(name => 'H 100644 ' + id + ' 0\t' + name + '\0').join('');
  const { result, commands } = await probe({ '--stage': [0, entries], 'core.ignorecase': [0, 'false\n'] });
  expect(result.watch).toMatchObject({ ok: true, matches: [path] });
  expect(commands.find(args => args.includes('--stage'))?.slice(5)).toStrictEqual([
    'ls-files', '-v', '--stage', '--full-name', '-z', '--', ':(top,literal)',
  ]);
  expect(commands.findLast(args => args.includes('ls-files'))?.slice(5)).toStrictEqual([
    'ls-files', '--full-name', '-z', '--format=%(stage) %(eolinfo:index) %(eolattr)%x09%(path)', '--', ':(top,literal)' + path,
  ]);
  expect(commands.flat()).not.toContain('check-ignore');
});

test('does not treat a short filesystem alias as a deleted tracked file', async () => {
  const identity = fileOps.entryIdentity;
  const lookup = vi.spyOn(fileOps, 'entryIdentity').mockImplementation(async name =>
    identity(name.replace(/VERYLO~1\.TS$/, 'very-long-name.ts')));
  onTestFinished(() => { lookup.mockRestore(); });
  const alias = 'src/VERYLO~1.TS';
  const { result } = await probe({
    '--stage': [0, 'H 100644 ' + id + ' 0\t' + alias + '\0'], HEAD: [1, ''],
  }, false, {
    'src/very-long-name.ts': source,
    'qa/features/order.yaml': JSON.stringify({ ...JSON.parse(featureText), watchPaths: [alias] }),
  });
  expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  expect(result).not.toHaveProperty('reviewHash');
});

test('rejects a tracked alias when its entry is replaced during enumeration', async () => {
  const identity = fileOps.entryIdentity;
  const lookup = vi.spyOn(fileOps, 'entryIdentity').mockImplementation(async name =>
    name.endsWith('NEW.ts') ? 'replaced' : identity(name));
  onTestFinished(() => { lookup.mockRestore(); });
  const { result } = await probe({ '--stage': [0, 'H 100644 ' + id + ' 0\tsrc/NEW.ts\0'] });
  expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  expect(result).not.toHaveProperty('reviewHash');
});

test('does not open unrelated entries to resolve exact tracked names', async () => {
  const identity = fileOps.entryIdentity;
  const lookup = vi.spyOn(fileOps, 'entryIdentity').mockImplementation(async name => {
    if (name.endsWith('private.txt')) throw new Error('EACCES');
    return identity(name);
  });
  onTestFinished(() => { lookup.mockRestore(); });
  const entries = answers['--stage']![1] + 'H 100644 ' + id + ' 0\tprivate.txt\0';
  const { result } = await probe({ '--stage': [0, entries] }, false, { [path]: source, 'private.txt': 'private' });
  expect(result.watch).toMatchObject({ ok: true, matches: [path] });
  expect(result.reviewHash).toBeDefined();
});

test('does not guess the Git name of a differently spelled tracked file', async () => {
  const { result, commands } = await probe({
    '--stage': [0, 'H 100644 ' + id + ' 0\tsrc/café.ts\0'],
    'core.precomposeunicode': [0, 'true\n'], 'check-attr': [128, ''],
  }, false, { 'src/cafe\u0301.ts': 'note' });
  expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  expect(commands.flat()).not.toContain('hash-object');
});

test('asks Git to check the literal disk path for each untracked component', async () => {
  const { result, commands } = await probe({ '--stage': [0, ''] });
  expect(result.watch).toMatchObject({ ok: true, matches: [path] });
  expect(commands.filter(args => args.includes('check-ignore')).map(args => args.slice(5))).toStrictEqual([
    ['check-ignore', '--no-index', '-q', '--', './src'], ['check-ignore', '--no-index', '-q', '--', './src/new.ts'],
  ]);
});

test('distinguishes a missing file from a gitlink at a directory prefix', async () => {
  const prefix = 'src';
  const record = (mode: string): Record<string, Answer> => ({
    '--stage': [0, 'S ' + mode + ' ' + id + ' 0\t' + prefix + '\0'],
  });
  const file = await probe(record('100644'), false, {});
  expect(file.result.watch).toMatchObject({ ok: true, matches: [] });
  const conflict = await probe({ '--stage': [0, 'M 100644 ' + id + ' 3\tsrc\0'] }, false, {});
  expect(conflict.result.watch).toMatchObject({ ok: true, matches: [] });
  expect(conflict.result.reviewHash).toBeDefined();
  const regular = await probe({ '--stage': [0, 'M 100644 ' + id + ' 3\tsrc\0'] }, false, { src: 'file' });
  expect(regular.result.watch).toMatchObject({ ok: true, matches: [] });
  expect(regular.result.reviewHash).toBeDefined();
  const link = await probe(record('160000'), false, {});
  expect(link.result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
});

test('keeps conflicts on a hidden sibling outside the watched glob', async () => {
  const sibling = await probe({ '--stage': [0, answers['--stage']![1] + 'M 100644 ' + id + ' 3\tsrc/.notes\0'] });
  expect(sibling.result.watch).toMatchObject({ ok: true, matches: [path] });
  expect(sibling.result.reviewHash).toBeDefined();
});

test.each(['src', 'Src'])('rejects ambiguous tracked prefixes with %s first', async first => {
  const other = first === 'src' ? 'Src' : 'src';
  const entries = [first + '/a.ts', other + '/b.ts'].map(name => 'H 100644 ' + id + ' 0\t' + name + '\0').join('');
  const { result } = await probe({ 'core.ignorecase': [0, 'true\n'], '--stage': [0, entries] });
  expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
});

test('does not reject case collisions outside the watched subtree', async () => {
  const entries = ['lib/a.ts', 'Lib/b.ts'].map(name => 'H 100644 ' + id + ' 0\t' + name + '\0').join('');
  const { result } = await probe({ 'core.ignorecase': [0, 'true\n'], '--stage': [0, entries + answers['--stage']![1]] });
  expect(result.watch).toMatchObject({ ok: true, matches: [path] });
});

test('reports that the QA checkout cannot be verified if Git cannot read its index', async () => {
  const { result } = await probe({ '--stage': [128, ''] });
  expect(result.diagnostics).toStrictEqual([{
    path: 'qa', pointer: '', line: null, code: 'unexpected_file', message: 'Git の追跡状態を確認できません',
  }]);
});

test('preserves embedded tabs and distinguishes absent metadata from a zero-length checkout', async () => {
  const sparse = 'S 100644 ' + id + ' 0\tsrc/not\tpresent.ts\0';
  const files = { 'qa/features/order.yaml': featureText.replace('src/**', 'src/notpresent.ts') };
  const { result } = await probe({ HEAD: [1, ''], '--stage': [0, sparse] }, false, files);
  expect(result.watch).toMatchObject({ ok: true, matches: [] });
  const joined = await probe({ HEAD: [1, ''], '--stage': [0, sparse.replace('\tpresent.ts', 'present.ts')] }, false, files);
  expect(joined.result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  const extension = { 'qa/features/order.yaml': featureText.replace('src/**', 'src/*.ts') };
  const complete = await probe({ HEAD: [1, ''], '--stage': [0, sparse] }, false, extension);
  expect(complete.result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  expect(complete.result).not.toHaveProperty('reviewHash');
  const cut = await probe({ HEAD: [1, ''], '--stage': [0, sparse.replace('\tpresent.ts', '')] }, false, extension);
  expect(cut.result.watch).toMatchObject({ ok: true, matches: [] });
});

test.each(['H 100644 ' + id + ' 2', 'M 100644 ' + id + ' 0'])('rejects conflict metadata %s before conversion', async row => {
  const { result, commands } = await probe({ '--stage': [0, row + '\t' + path + '\0'] });
  expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  expect(commands.flat()).not.toContain('hash-object');
  expect(result).not.toHaveProperty('reviewHash');
});

test('uses exact managed names for case-sensitive HEAD trees', async () => {
  const identity = fileOps.entryIdentity;
  const lookup = vi.spyOn(fileOps, 'entryIdentity').mockImplementation(async name =>
    name.endsWith('QA') ? undefined : identity(name));
  onTestFinished(() => { lookup.mockRestore(); });
  const other = entry('QA', '040000 tree', 'c'.repeat(64));
  const both = await probe({ 'ls-tree': [0, other + entry('qa', '040000 tree', qa)] });
  expect(both.result.watch).toMatchObject({ ok: true, baseline: { previousPaths: plan.watchPaths } });
  const only = await probe({ 'ls-tree': [0, other] });
  expect(only.result.watch).toMatchObject({ ok: true, baseline: { previousPaths: [] } });
});

test('rejects canonical collisions only when Git precomposes paths', async () => {
  const names = ['src/café.ts', 'src/cafe\u0301.ts'];
  const rows = names.map(name => 'H 100644 ' + id + ' 0\t' + name + '\0').join('');
  const entries: Answer = [0, rows];
  const composed = await probe({
    '--stage': entries, 'core.precomposeunicode': [0, 'true\n'], 'check-attr': [0, 'src/café.ts\0text\0unspecified\0'],
  }, false, { 'src/cafe\u0301.ts': source });
  expect(composed.result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  expect(composed.commands.find(args => args.includes('check-attr'))?.slice(5))
    .toStrictEqual(['check-attr', '-z', 'text', '--', names[1]]);
  const separate = await probe({ '--stage': entries, 'core.precomposeunicode': [0, 'false\n'] });
  expect(separate.result.watch).toMatchObject({ ok: true, matches: [path] });
});

test.each<[number, string]>([
  [128, 'src/café.ts\0text\0unspecified\0'], [0, 'another.ts\0text\0unspecified\0'], [0, path + '\0text\0unspecified\0'],
])(
  'does not guess a Git spelling when its query fails (%i, %j)', async (code, output) => {
    const { result, commands } = await probe({
      'core.precomposeunicode': [0, 'true\n'], 'check-attr': [code, output],
    }, false, { 'src/cafe\u0301.ts': source });
    expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
    expect(result).not.toHaveProperty('reviewHash');
    expect(commands.flat()).not.toContain('hash-object');
    const tracked = await probe({
      'core.precomposeunicode': [0, 'true\n'], 'check-attr': [code, output],
      '--stage': [0, 'H 100644 ' + id + ' 0\tsrc/cafe\u0301.ts\0'],
    }, false, { 'src/cafe\u0301.ts': source });
    expect(tracked.result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
    expect(tracked.result).not.toHaveProperty('reviewHash');
  },
);

test('does not ask Git for the worktree spelling of a deleted index entry', async () => {
  const { result, commands } = await probe({
    'core.precomposeunicode': [0, 'true\n'], '--stage': [0, 'H 100644 ' + id + ' 0\tsrc/cafe\u0301.ts\0'],
  }, false, {});
  expect(commands.flat()).not.toContain('check-attr');
  expect(result.watch).toMatchObject({ ok: true, matches: [] });
  expect(result.reviewHash).toBeDefined();
});

test('does not merge tracked names with distinct lowercase spellings', async () => {
  const entries = ['src/straße.ts', 'src/strasse.ts'].map(name => 'H 100644 ' + id + ' 0\t' + name + '\0').join('');
  const { result } = await probe({ 'core.ignorecase': [0, 'true\n'], '--stage': [0, entries + answers['--stage']![1]] });
  expect(result.watch).toMatchObject({ ok: true, matches: [path] });
});

/** isHeld に当たる問いの答えを、release を呼ぶまで返さない。 */
function holdAnswers(isHeld: (args: readonly string[]) => boolean) {
  const held: { args: readonly string[]; release: () => void }[] = [];
  hold.mockImplementation(args => {
    if (!isHeld(args)) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    held.push({ args, release: resolve });
    return promise;
  });
  onTestFinished(() => {
    hold.mockReset();
    for (const { release } of held) release();
  });
  return held;
}

const INDEX_QUESTIONS = ['core.ignorecase', 'core.precomposeunicode', '--stage'];
const collision = ['src/new.ts', 'src/NEW.ts'].map(name => 'H 100644 ' + id + ' 0\t' + name + '\0').join('');
const arrivals = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]
  .map(order => order.map(index => INDEX_QUESTIONS[index]!));

test.each(arrivals)('reads the same index whichever answer arrives first (%s, %s, %s)', async (...order) => {
  for (const [changes, watch] of [
    [{}, { ok: true, matches: [path] }],
    [{ 'core.ignorecase': [0, 'true\n'], '--stage': [0, collision] }, { ok: false, reason: 'code_unavailable' }],
    [{ 'core.ignorecase': [128, ''] }, { ok: false, reason: 'paths_unknown' }],
    [{ 'core.precomposeunicode': [128, ''] }, { ok: false, reason: 'paths_unknown' }],
    [{ '--stage': [128, ''] }, { ok: false, reason: 'paths_unknown' }],
  ] satisfies [Record<string, Answer>, object][]) {
    hold.mockReset();
    const expected = (await probe(changes)).result;
    expect(expected.watch).toMatchObject(watch);
    const held = holdAnswers(args => INDEX_QUESTIONS.some(name => args.includes(name)));
    const review = probe(changes);
    await vi.waitFor(() => expect(held).toHaveLength(INDEX_QUESTIONS.length));
    for (const name of order) {
      held.find(({ args }) => args.includes(name))!.release();
      await setImmediate();
    }
    const { result } = await review;
    expect(result.diagnostics).toStrictEqual(expected.diagnostics);
    expect(result.watch).toStrictEqual(expected.watch);
    expect(result.reviewHash).toBe(expected.reviewHash);
  }
});

const ATTRIBUTE_FILES: Record<string, Answer> = { ':(top,glob)**/.gitattributes': [0, '.gitattributes\0'] };
const differentEol = 'i/lf    w/crlf  attr/-text            \t' + path + '\0';
const late = ([
  ['check-attr', 'unsafe filter', [0, path + '\0filter\0custom\0']],
  ['check-attr', 'failed', [128, '']],
  ['check-attr', 'safe', undefined],
  ['--eol', 'different', [0, differentEol]],
  ['--eol', 'failed', [128, '']],
  ['--eol', 'safe', undefined],
] satisfies [string, string, Answer | undefined][]).flatMap(([name, label, answer]) =>
  [true, false].map(pinned => ({ name, label, answer, pinned })));

test.each(late)('converts nothing until the last attribute answer arrives ($name, pinned: $pinned, $label)', async ({ name, answer, pinned }) => {
  const isPinned = (args: readonly string[]) => args.includes('--attr-source=HEAD');
  const held = holdAnswers(args => args.includes(name) && isPinned(args) === pinned);
  const good = answers[name]!;
  const review = probe({
    ...ATTRIBUTE_FILES,
    [name]: pinned ? good : answer ?? good,
    ['pinned-' + name]: pinned ? answer ?? good : good,
  });
  const started = () => respond.mock.calls.map(([args]) => args);
  await vi.waitFor(() => expect(started().filter(args => args.includes(name)).map(isPinned).sort()).toStrictEqual([false, true]));
  // 偽の Git の答えはすぐ届くので、次の周回までには、保留した答えを待たない処理がすべて進む。
  await setImmediate();
  expect(started().flat()).not.toContain('hash-object');
  expect(held).toHaveLength(1);
  held[0]!.release();
  const { result, commands } = await review;
  if (answer) {
    expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
    expect(result).not.toHaveProperty('reviewHash');
    expect(commands.flat()).not.toContain('hash-object');
  } else {
    expect(result.watch).toMatchObject({ ok: true, matches: [path] });
    expect(result.reviewHash).toBeDefined();
    expect(commands.filter(args => args.includes('hash-object'))).toHaveLength(1);
  }
});

test('asks about the attributes of one name at a time, and converts nothing until all are known', async () => {
  const held = holdAnswers(args => args.includes('check-attr'));
  const review = probe({
    ...ATTRIBUTE_FILES,
    'core.ignorecase': [0, 'true\n'],
    'check-attr': [0, 'ASKED\0filter\0unset\0'],
  }, false, { 'Src/new.ts': source });
  const converted = () => respond.mock.calls.filter(([args]) => args.includes('hash-object'));
  const names = () => held.map(({ args }) => args.at(-1)!);
  await vi.waitFor(() => expect(held).toHaveLength(2));
  await setImmediate();
  const [name] = names();
  expect(['Src/new.ts', path]).toContain(name);
  expect(names()).toStrictEqual([name, name]);
  held[0]!.release();
  await setImmediate();
  expect(held).toHaveLength(2);
  held[1]!.release();
  await vi.waitFor(() => expect(held).toHaveLength(4));
  const rest = name === path ? 'Src/new.ts' : path;
  expect(names().slice(2)).toStrictEqual([rest, rest]);
  held[2]!.release();
  await setImmediate();
  expect(converted()).toHaveLength(0);
  held[3]!.release();
  const { result } = await review;
  expect(held).toHaveLength(4);
  expect(converted()).toHaveLength(1);
  expect(result.watch).toMatchObject({ ok: true, matches: [path] });
  expect(result.reviewHash).toBeDefined();
});

test.each<{ label: string; answer: Answer; safe: boolean }>([
  { label: 'a driver exists', answer: [0, 'filter.unset.clean\n'], safe: false },
  { label: 'failed', answer: [128, ''], safe: false },
  { label: 'no driver', answer: [1, ''], safe: true },
])('converts nothing until it knows whether filter=unset names a driver ($label)', async ({ answer, safe }) => {
  const held = holdAnswers(args => args.includes('--get-regexp'));
  const review = probe({ config: answer });
  const converted = () => respond.mock.calls.filter(([args]) => args.includes('hash-object'));
  await vi.waitFor(() => expect(held).toHaveLength(1));
  await setImmediate();
  expect(held[0]!.args.slice(-3)).toStrictEqual(['--name-only', '--get-regexp', '^filter\\.unset\\.']);
  expect(converted()).toHaveLength(0);
  held[0]!.release();
  const { result } = await review;
  if (safe) {
    expect(converted()).toHaveLength(1);
    expect(result.watch).toMatchObject({ ok: true, matches: [path] });
    expect(result.reviewHash).toBeDefined();
  } else {
    expect(converted()).toHaveLength(0);
    expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
    expect(result).not.toHaveProperty('reviewHash');
  }
});
