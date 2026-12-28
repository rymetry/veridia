import { expect, test } from 'vitest';
import { findProblems, type MutationReport } from '../mutation/check-report.ts';
import { formatKillRecords, parseKillRecords, type KillRecord } from '../mutation/kill-reasons.ts';

type Mutant = MutationReport['files'][string]['mutants'][number];
const FILE = 'packages/core/src/a.ts';

function mutant(status: string, rest: Partial<Mutant> = {}): Mutant {
  const location = { start: { line: 7 } };
  return {
    id: 'm1',
    mutatorName: 'Block',
    replacement: '{}',
    status,
    killedBy: [],
    location,
    ...rest,
  };
}
const reportOf = (...mutants: Mutant[]): MutationReport => ({ files: { [FILE]: { mutants } } });
const record = (errors: string[], rest: Partial<KillRecord> = {}): KillRecord => ({
  mutant: 'm1',
  test: 'x.test.ts#first',
  errors,
  ...rest,
});
const NO_RECORD =
  'テストが落ちた理由の記録がありません（中断した結果が残っているときは、.mutator/ を消すと直ります）。';
const problem = (text: string) => [`${FILE}:7 Block [m1] ${text} 置き換え: {}`];

test('a report without mutants is a problem, because nothing was checked', () => {
  expect(findProblems({ files: {} }, [])).toEqual(['変異が1件もありません。']);
  expect(findProblems(reportOf(), [])).toEqual(['変異が1件もありません。']);
});

test.each(['Survived', 'NoCoverage', 'Timeout', 'RuntimeError', 'Pending', 'SomethingNew'])(
  'a mutant that no test detected is a problem: %s',
  (status) => {
    const other = mutant('CompileError', { id: 'm2' });
    const survived = mutant(status, { statusReason: 'possibly in a child process' });
    expect(findProblems(reportOf(other, survived), [])).toEqual(
      problem(`検出されていません（${status}）。`),
    );
  },
);

test('a mutant that does not compile is not a problem', () => {
  expect(findProblems(reportOf(mutant('CompileError')), [])).toEqual([]);
});

test.each([
  ['disabled: 等価', true],
  ['accepted: 等価', true],
  ['disabled: ', false],
  ['disabled', false],
  ['arid', false],
  ['not disabled: 等価', false],
  [undefined, false],
])('a mutant is excluded only with a reason: %j', (statusReason, accepted) => {
  const ignored = mutant('Ignored', statusReason === undefined ? {} : { statusReason });
  expect(findProblems(reportOf(ignored), [])).toEqual(
    accepted ? [] : problem(`除外の理由が書かれていません（${statusReason ?? '記載なし'}）。`),
  );
});

const killed = mutant('Killed', { killedBy: ['x.test.ts#first', 'x.test.ts#second'] });

test.each([
  ['an assertion', [record(['AssertionError'])]],
  ['an error of the code', [record(['Error'])]],
  ['an assertion after an accident', [record(['TypeError', 'AssertionError'])]],
  [
    'an assertion of another test',
    [record(['TypeError']), record(['AssertionError'], { test: 'x.test.ts#second' })],
  ],
])('a mutant that %s detected is not a problem', (_, records) => {
  expect(findProblems(reportOf(killed), records)).toEqual([]);
});

test.each(['EvalError', 'RangeError', 'ReferenceError', 'SyntaxError', 'TypeError', 'URIError'])(
  'a mutant that only a built-in error stopped is a problem: %s',
  (name) => {
    expect(findProblems(reportOf(killed), [record([name])])).toEqual(
      problem(`組み込みの例外（${name}）で落ちただけです。`),
    );
  },
);

test.each(['', 'expected 1 to be 2', 'TypeError: x is not a function'])(
  'a detection whose reason is not the name of an error is a problem: %j',
  (name) => {
    expect(findProblems(reportOf(killed), [record([name])])).toEqual(problem(NO_RECORD));
  },
);

test('a detection without a record of the reason is a problem', () => {
  const unrelated = [
    record(['AssertionError'], { mutant: 'm2' }),
    record(['AssertionError'], { test: 'x.test.ts#third' }),
    record([], {}),
  ];
  expect(findProblems(reportOf(killed), unrelated)).toEqual(problem(NO_RECORD));
});

test('every problem of every file is reported on one line', () => {
  const report = {
    files: {
      'a.ts': { mutants: [mutant('Survived', { replacement: '{\n  a;\n}' })] },
      'b.ts': { mutants: [mutant('Timeout', { id: 'm2' })] },
    },
  };
  expect(findProblems(report, [])).toEqual([
    'a.ts:7 Block [m1] 検出されていません（Survived）。 置き換え: { a; }',
    'b.ts:7 Block [m2] 検出されていません（Timeout）。 置き換え: {}',
  ]);
});

test('of the records of one mutant and one test, the last one counts', () => {
  const [old, otherTest, otherMutant, latest] = [
    record(['AssertionError']),
    record(['Error'], { test: 'x.test.ts#second' }),
    record(['Error'], { mutant: 'm2' }),
    record(['TypeError']),
  ];
  const records = parseKillRecords(formatKillRecords([old, otherTest, otherMutant, latest]));
  expect(records).toEqual([latest, otherTest, otherMutant]);
  expect(parseKillRecords('')).toEqual([]);
});

test('a record that was cut off tells how to go on', () => {
  const text = formatKillRecords([record(['Error'])]);
  expect(() => parseKillRecords(text.slice(0, -5))).toThrow('.mutator/ を消して');
});
