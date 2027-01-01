import type { ExecFileOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { calculateReview, openArtifactReader, readReviewInput } from '../src/index.ts';
import { approval, watched } from './gate-approval-fixtures.ts';
import { featureText, now, plan, project } from './gate-fixtures.ts';
import { workspaceWith } from './workspace.ts';

type Answer = readonly [code: number, stdout: string];
const respond = vi.hoisted(() => vi.fn<(args: readonly string[], options: ExecFileOptions) => Answer>());
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFile(_file: string, args: readonly string[], options: ExecFileOptions, done: (error: unknown, stdout: Buffer) => void) {
    const [code, text] = respond(args, options);
    done(code ? { code } : null, Buffer.from(text));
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
  'check-attr': [0, path + '\0filter\0unset\0' + path + '\0working-tree-encoding\0utf-8\0'],
  'core.ignorecase': [1, ''],
  config: [1, ''],
  'hash-object': [0, blob + '\n'],
  ':(top,glob)**/.gitattributes': [0, 'H .gitattributes\0H src/.gitattributes\0'],
  'ls-files': [0, 'lf \n'],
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
    const [code, output] = pinned || changes[command] || answers[command]!;
    return [code, output.replace('ROOT', cwd)];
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
    expect(args).toEqual(expect.arrayContaining(['--no-optional-locks', '-c', 'core.fsmonitor=false']));
    expect(options.env).toStrictEqual({ PATH: expect.any(String), GIT_NO_LAZY_FETCH: '1' });
    expect(options.encoding).toBe('buffer');
    expect(options.shell).toBeFalsy();
    expect(args).not.toContain('-w');
  }
  const query = (name: string) => commands.find(args => args.includes(name))?.slice(-2);
  expect(query('ls-tree')).toStrictEqual([head, '--']);
  const conversions = commands.filter(args => args.includes('check-attr') || args.includes('hash-object'));
  expect(conversions.map(args => args.slice(3))).toStrictEqual([
    ['check-attr', '-z', '--all', '--', path],
    ['hash-object', '--', path],
  ]);
  expect(commands.findLast(args => args.includes('ls-files'))?.slice(-2)).toStrictEqual(['--', ':(top,literal)' + path]);
  expect(commands.find(args => args.includes('ls-files'))?.slice(-7)).toStrictEqual([
    'ls-files', '-t', '-z', '--cached', '--deleted', '--', ':(top,glob)**/.gitattributes',
  ]);
  expect(commands.flat()).not.toContain('--attr-source=HEAD');
  expect(commands.find(args => args.includes('ls-tree'))).toContain('--full-tree');
  expect(commands.find(args => args.includes('config'))).toEqual(expect.arrayContaining([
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
  ['qa is a file', { 'ls-tree': [0, entry('qa')] }],
  ['case collision', { 'ls-tree': [0, entry('QA', '040000 tree', qa) + entry('qa', '040000 tree', qa)] }],
  ['features is a file', { [qa]: [0, entry('features')] }],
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

test('ignores an unrelated QA directory with a common prefix', async () => {
  const { result } = await probe({ [qa]: [0, entry('features-old')] });
  expect(result.watch).toMatchObject({ ok: true, baseline: { previousPaths: [] } });
});

test.each<[string, Answer]>([
  [':(top,glob)**/.gitattributes', [128, '']],
  ['check-attr', [128, '']], ['config', [128, '']], ['hash-object', [128, blob]],
  ['hash-object', [0, id]], ['ls-files', [128, '']], ['core.ignorecase', [128, '']],
])('denies approval if %s with %j cannot establish the stored bytes', async (name, answer) => {
  const { result, commands } = await probe({ [name]: answer });
  expect(result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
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
  ['mixed text=auto eol=lf\n', source], ['crlf \n', source], ['crlf text\n', 'code\n'], ['lf text=auto\n', 'code\n'],
])('respects existing line endings only in automatic mode (%j)', async (output, text) => {
  const { input } = await probe({ 'ls-files': [0, output!] });
  expect(input.snapshot?.watch.files).toStrictEqual([{ path, bytes: Buffer.from(text!) }]);
});

test('leaves multiple index stages unresolved and keeps code out of an unknown environment', async () => {
  const unmerged = await probe({ 'ls-files': [0, 'crlf \nlf \n'] });
  expect(unmerged.result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  const uncertain = await probe({ HEAD: [128, ''] });
  expect(uncertain.input.snapshot?.watch.files).toStrictEqual([]);
  expect(uncertain.commands.flat()).not.toContain('check-attr');
});

test.each([['false', ':(top,literal)'], ['true', ':(top,literal,icase)']])(
  'uses the configured path comparison for an index lookup (%s)', async (value, magic) => {
    const { commands, result } = await probe({
      HEAD: [1, ''], '--is-inside-work-tree': [0, 'true\nROOT\nApp/\n'], 'core.ignorecase': [0, value + '\n'],
    });
    expect(result.watch).toMatchObject({ ok: true, matches: [path] });
    expect(commands.find(args => args.includes('core.ignorecase'))?.slice(-3)).toStrictEqual([
      'config', '--type=bool', 'core.ignorecase',
    ]);
    expect(commands.findLast(args => args.includes('ls-files'))?.at(-1)).toBe(magic + 'App/' + path);
  },
);

test('needs no conversion attributes for zero matches', async () => {
  const { result, commands } = await probe({ ':(top,glob)**/.gitattributes': [128, ''] }, false, {});
  expect(result.reviewHash).toBeDefined();
  expect(result.watch).toMatchObject({ ok: true, matches: [] });
  expect(commands.flat()).not.toContain('ls-files');
});

test('uses one verified attribute source for conversion and the line-ending lookup', async () => {
  const sparse: Record<string, Answer> = { ':(top,glob)**/.gitattributes': [0, 'S .gitattributes\0'] };
  const { commands, result } = await probe(sparse);
  expect(result.reviewHash).toBeDefined();
  const conversions = commands.filter(args => args.includes('check-attr') || args.includes('hash-object'));
  expect(conversions.map(args => args.slice(3))).toStrictEqual([
    ['check-attr', '-z', '--all', '--', path],
    ['--attr-source=HEAD', 'check-attr', '-z', '--all', '--', path],
    ['--attr-source=HEAD', 'hash-object', '--', path],
  ]);
  expect(commands.findLast(args => args.includes('ls-files'))).toContain('--attr-source=HEAD');
  const failure = await probe({ ...sparse, 'pinned-check-attr': [128, answers['check-attr']![1]] });
  expect(failure.result.watch).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  expect(failure.commands.flat()).not.toContain('hash-object');
});
