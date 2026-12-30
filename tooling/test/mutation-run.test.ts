import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { formatKillRecords, parseKillRecords, type KillRecord } from '../mutation/kill-reasons.ts';

const file = 'packages/core/src/a.ts';
const mutant = (id: string, status: string, statusReason?: string) => ({
  id,
  status,
  statusReason,
  killedBy: status === 'Killed' ? ['x.test.ts#first'] : [],
  mutatorName: 'Block',
  replacement: '{}',
  location: { start: { line: 7 } },
});
const record = (mutant: string, error = 'AssertionError') => ({
  mutant,
  test: 'x.test.ts#first',
  errors: [[error]],
});
const outside = mutant('outside', 'Pending');
const previous = [record('outside'), record('current'), record('error', 'TypeError')];
const { PATH, SystemRoot } = process.env;
const env = { PATH, SystemRoot, HOME: tmpdir(), XDG_CONFIG_HOME: tmpdir(), GIT_CONFIG_NOSYSTEM: '1' };

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
}

function createHistory() {
  const root = mkdtempSync(join(tmpdir(), 'history-'));
  git(root, 'init', '--quiet', '--template=');
  git(root, 'config', 'user.name', 'test');
  git(root, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(join(root, 'file^{commit}'), 'content');
  git(root, 'add', 'file^{commit}');
  function commit(message: string) {
    git(root, 'commit', '--allow-empty', '-qm', message);
    return git(root, 'rev-parse', 'HEAD');
  }
  const first = commit('first');
  git(root, 'tag', '-a', 'release', '-m', 'release');
  const main = commit('main');
  git(root, 'update-ref', 'refs/remotes/origin/main', main);
  const head = commit('head');
  return { root, first, main, head };
}

const history = createHistory();
const retrySelection = (...only: string[]) => ({
  'kill-matrix': true,
  shard: '1/1',
  include: [file],
  only,
});

function run(
  args: string[],
  mutants: ReturnType<typeof mutant>[],
  counts: Record<string, number> = {},
  options: {
    origin?: boolean;
    scope?: 'diff' | 'all';
    retry?: ReturnType<typeof mutant>[];
    retryRecords?: KillRecord[];
  } = {},
) {
  const { scope = 'diff', retry = [], retryRecords = [] } = options;
  const root = mkdtempSync(join(tmpdir(), 'mutation-'));
  if (args[0] === '--diff') {
    cpSync(join(history.root, '.git'), join(root, '.git'), { recursive: true });
    if (options.origin === false) git(root, 'update-ref', '-d', 'refs/remotes/origin/main');
  }
  cpSync(new URL('../mutation/', import.meta.url), join(root, 'tooling/mutation'), {
    recursive: true,
  });
  const module = join(root, 'node_modules/@mizchi/mutator');
  mkdirSync(module, { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(join(module, 'package.json'), '{"type":"module","main":"cli.js"}');
  writeFileSync(
    join(module, 'cli.js'),
    `
    import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
    import { parseArgs } from 'node:util';
    const { values } = parseArgs({ options: {
      reporter: { type: 'string', multiple: true },
      'report-dir': { type: 'string' },
      since: { type: 'string' },
      'kill-matrix': { type: 'boolean' },
      shard: { type: 'string' },
      include: { type: 'string', multiple: true },
      only: { type: 'string', multiple: true },
    } });
    const { reporter, 'report-dir': dir, ...selection } = values;
    appendFileSync('calls', JSON.stringify(selection) + '\\n');
    const mutants = selection.only ? ${JSON.stringify(retry)} : ${JSON.stringify(mutants)};
    if (selection.only) {
      appendFileSync('.mutator/kill-reasons.jsonl', ${JSON.stringify(formatKillRecords(retryRecords))});
    }
    if (reporter.includes('json')) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(dir + '/mutation.json', JSON.stringify({ files: { '${file}': { mutants } } }));
    }
    if (reporter.includes('agent')) console.log(JSON.stringify({
      scope: ${JSON.stringify(scope)}, counts: ${JSON.stringify(counts)}, warnings: [
        { kind: 'childProcessTest', test: 'x.test.ts#first', message: 'command with arguments' },
        { kind: 'skippedTest', message: 'skipped test' },
      ],
    }));
  `,
  );
  const reasons = join(root, '.mutator/kill-reasons.jsonl');
  mkdirSync(join(root, '.mutator'));
  writeFileSync(reasons, formatKillRecords(previous));
  writeFileSync(join(root, 'calls'), '');
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ['--experimental-strip-types', 'tooling/mutation/run.ts', ...args],
    // Hook が別のリポジトリを指したままでも、比較先は実行対象のリポジトリで解決する。
    { cwd: root, env: { ...env, GIT_DIR: join(history.root, '.git') }, encoding: 'utf8' },
  );
  const calls = readFileSync(join(root, 'calls'), 'utf8').split('\n').filter(Boolean);
  return {
    status,
    stdout,
    stderr,
    calls: calls.map((line) => JSON.parse(line)),
    records: parseKillRecords(readFileSync(reasons, 'utf8')),
  };
}

test('an empty diff succeeds without dropping unrelated detections', () => {
  const result = run(['--diff'], [outside]);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('判定対象は0件');
  expect(result.stderr).toContain('x.test.ts');
  expect(result.stderr).not.toContain('command with arguments');
  expect(result.stderr).toContain('skipped test');
  expect(result.calls).toEqual([{ since: history.main }]);
  expect(result.records).toEqual(previous);
});

test('a full report cannot pass as an empty diff', () => {
  const result = run(['--diff'], [outside], {}, { scope: 'all' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('mutator の報告が差分ではありません。');
  expect(result.calls).toEqual([{ since: history.main }]);
  expect(result.records).toEqual(previous);
});

test('a diff retries only undecided mutants in an isolated snapshot', () => {
  const result = run(
    ['--diff', 'HEAD~2'],
    [outside, mutant('fresh', 'Timeout')],
    { Timeout: 1 },
    { retry: [mutant('fresh', 'Killed')], retryRecords: [record('fresh')] },
  );
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('Killed 1');
  expect(result.stdout).not.toContain('Pending');
  expect(result.calls).toEqual([{ since: history.first }, retrySelection('fresh')]);
  expect(result.records).toEqual([...previous, record('fresh')]);
});

test('a diff fails when a timeout and a built-in error remain after retry', () => {
  const timedOut = mutant('slow', 'Timeout');
  const accidental = mutant('error', 'Killed');
  const result = run(
    ['--diff'],
    [outside, timedOut, accidental],
    { Timeout: 1, Killed: 1 },
    { retry: [timedOut, accidental] },
  );
  expect(result.status).toBe(1);
  expect(result.calls).toEqual([{ since: history.main }, retrySelection('slow', 'error')]);
  expect(result.stderr).toContain('[slow] 検出されていません（Timeout）');
  expect(result.stderr).toContain('[error] 組み込みの例外（TypeError）で落ちただけです。');
  expect(result.stderr).toContain('変異テストの問題: 2件');
});

test.each(['Survived', 'NoCoverage', 'Pending'])('a diff fails for selected %s', (status) => {
  const result = run(['--diff'], [outside, mutant('current', status)], { [status]: 1 });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(status);
  expect(result.stderr).not.toContain('[outside]');
});

test('a full run checks all mutants and prunes old detections', () => {
  const result = run([], [mutant('current', 'Killed'), outside]);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('[outside] 検出されていません（Pending）');
  expect(result.calls).toEqual([{}]);
  expect(result.records).toEqual([record('current')]);
});

test.each([[''], ['   '], ['--help'], ['a', 'b']])(
  'invalid diff args starting with %j do not run mutator',
  (...args) => {
    const result = run(['--diff', ...args], []);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('pnpm mutation:diff [ref]');
    expect(result.calls).toEqual([]);
  },
);

test.each([
  ['HEAD', history.head],
  ['release', history.first],
  [history.main, history.main],
] as const)('an explicit %s works without origin/main', (ref, commit) => {
  const result = run(['--diff', ref], [], {}, { origin: false });
  expect(result.status).toBe(0);
  expect(result.calls).toEqual([{ since: commit }]);
});

test.each([
  'origin/main',
  'missing',
  'HEAD..HEAD',
  'HEAD...HEAD',
  'HEAD^{tree}',
  'HEAD:file',
  '^HEAD',
  // 親が1つのとき、Git は単一の ID を出力しても失敗する。
  'HEAD^@',
])('an invalid comparison %s stops before mutator starts', (ref) => {
  const useDefault = ref === 'origin/main';
  const args = useDefault ? ['--diff'] : ['--diff', ref];
  const result = run(args, [], {}, { origin: !useDefault });
  expect(result.calls).toEqual([]);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`比較先「${ref}」を単一のコミットに解決できません。`);
  expect(result.records).toEqual(previous);
});

test('a kill outside the diff needs its detecting tests before it can pass', () => {
  const rechecked = mutant('current', 'Pending', 'Rechecked outside the selection: Killed');
  const result = run(
    ['--diff'],
    [outside, rechecked],
    { Killed: 1 },
    { retry: [mutant('current', 'Killed')] },
  );
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('Killed 1');
  expect(result.calls).toEqual([{ since: history.main }, retrySelection('current')]);
});

test('a survivor outside the diff discovered by a recheck fails', () => {
  const rechecked = mutant(
    'previous',
    'Pending',
    'critical region: must be killed or accepted; Rechecked outside the selection: Survived',
  );
  const result = run(['--diff'], [outside, rechecked], { Survived: 1 });
  expect(result.status).toBe(1);
  expect(result.stdout).toContain('差分 0件、差分外の再検査 1件');
  expect(result.stderr).toContain('[previous] 検出されていません（Survived）');
  expect(result.stderr).not.toContain('[outside]');
});

test('an empty full run fails', () => {
  const result = run([], []);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('変異が1件もありません。');
});

test('an unexpected full run argument cannot start a mutation run', () => {
  const result = run(['HEAD'], []);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('pnpm mutation:diff [ref]');
  expect(result.calls).toEqual([]);
});

test('a missing diff result cannot pass as an empty diff', () => {
  const result = run(['--diff'], [outside], { NoCoverage: 1 });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('判定対象の件数が一致しません。');
});

test('a recheck preserves the reason for ignoring a mutant', () => {
  const accepted = mutant(
    'accepted',
    'Pending',
    'Rechecked outside the selection: Ignored; accepted: 同じ結果\n同じ副作用',
  );
  const missing = mutant(
    'missing',
    'Pending',
    'Rechecked outside the selection: Ignored; disabled',
  );
  const result = run(['--diff'], [accepted, missing], { Ignored: 2 });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('[missing] 除外の理由が書かれていません');
  expect(result.stderr).not.toContain('[accepted]');
});

test('a rechecked kill with no matching record fails', () => {
  const rechecked = mutant('previous', 'Pending', 'Rechecked outside the selection: Killed');
  const result = run(
    ['--diff'],
    [rechecked],
    { Killed: 1 },
    { retry: [mutant('previous', 'Killed')] },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('[previous] テストが落ちた理由の記録がありません');
});
