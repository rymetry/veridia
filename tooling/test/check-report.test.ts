import { expect, test } from 'vitest';
import { OperationError } from '../../packages/core/src/operation-error.ts';
import {
  findProblems,
  findUndecided,
  replaceMutants,
  type Mutant,
  type MutationReport,
} from '../mutation/check-report.ts';
import {
  findRepeated,
  formatKillRecords,
  namesOf,
  parseKillRecords,
  type KillRecord,
} from '../mutation/kill-reasons.ts';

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
/** errors は、原因を持たない例外の名前か、外側から原因までの名前。 */
const record = (
  errors: readonly (string | string[])[],
  rest: Partial<KillRecord> = {},
): KillRecord => ({
  mutant: 'm1',
  test: 'x.test.ts#first',
  errors: errors.map((names) => [names].flat()),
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
const FOUND = { file: FILE, id: 'm1' };

test.each([
  ['an assertion', [record(['AssertionError'])]],
  ['an error of the code', [record(['OperationError'])]],
  ['an assertion after an accident', [record(['TypeError', 'AssertionError'])]],
  [
    'an assertion of another test',
    [record(['TypeError']), record(['AssertionError'], { test: 'x.test.ts#second' })],
  ],
  ['an error of the code with a cause', [record([['OperationError', 'OperationError']])]],
  ['an assertion that the code wrapped', [record([['OperationError', 'AssertionError']])]],
  // 例外を期待と比べた結果。
  ['an assertion about an accident', [record([['AssertionError', 'Error', 'TypeError']])]],
])('a mutant that %s detected is not a problem', (_, records) => {
  expect(findProblems(reportOf(killed), records)).toEqual([]);
  expect(findUndecided(reportOf(killed), records)).toEqual([]);
});

test.each(['Error', 'TypeError', 'AggregateError', 'DataCloneError'])(
  'a mutant that only a built-in error stopped is a problem: %s',
  (name) => {
    expect(findProblems(reportOf(killed), [record([name])])).toEqual(
      problem(`組み込みの例外（${name}）で落ちただけです。`),
    );
    expect(findUndecided(reportOf(killed), [record([name])])).toEqual([FOUND]);
  },
);

test('a built-in error counts as one, also when the code wrapped it', () => {
  const wrapped = [record([['OperationError', 'OperationError', 'Error'], 'RangeError'])];
  expect(findProblems(reportOf(killed), wrapped)).toEqual(
    problem(
      '組み込みの例外（OperationError の原因は OperationError の原因は Error, RangeError）で落ちただけです。',
    ),
  );
  expect(findUndecided(reportOf(killed), wrapped)).toEqual([FOUND]);
});

test.each(['RuntimeError', 'Timeout'])(
  'a mutant that stopped the run is tried with the other tests: %s',
  (status) => {
    expect(findUndecided(reportOf(mutant(status)), [])).toEqual([FOUND]);
  },
);

test('only what a built-in error stopped is tried with the other tests', () => {
  const accident = record(['TypeError']);
  expect(findUndecided(reportOf({ ...killed, status: 'Survived' }), [accident])).toEqual([]);
  expect(findUndecided(reportOf(killed), [])).toEqual([]);
  expect(findUndecided(reportOf(killed), [record([''])])).toEqual([]);
});

test('only the mutants that were tried again get the new result', () => {
  const [first, second, third] = ['m1', 'm2', 'm3'].map((id) => mutant('Killed', { id }));
  const report = {
    files: { 'a.ts': { mutants: [first!, second!] }, 'b.ts': { mutants: [third!] } },
  };
  const again = (id: string) => mutant('Killed', { id, killedBy: ['x.test.ts#second'] });
  const latest = { files: { 'a.ts': { mutants: [again('m1'), again('m2')] } } };
  expect(replaceMutants(report, latest, [second!])).toEqual({
    files: { 'a.ts': { mutants: [first, again('m2')] }, 'b.ts': { mutants: [third] } },
  });
  expect(() => replaceMutants(report, latest, [third!])).toThrow('変異 m3 がありません');
});

test('the names of an error and of its causes are listed from the outside', () => {
  const error = new Error('outer', { cause: new Error('inner', { cause: new TypeError('x') }) });
  expect(namesOf(error)).toEqual(['Error', 'Error', 'TypeError']);
  expect(namesOf(new RangeError('x', { cause: 'text' }))).toEqual(['RangeError']);
  expect(namesOf({ message: 'thrown as it is' })).toEqual(['']);
});

test('an error of the platform is not taken for one of the code that has the same name', () => {
  const own = new OperationError('USAGE', 'x', {}, { cause: new Error('y') });
  expect(namesOf(own)).toEqual(['OperationError', 'Error']);
  expect(namesOf(new DOMException('x', 'OperationError'))).toEqual(['Error']);
});

test('a name that is used more than once is found', () => {
  expect(findRepeated(['a', 'b', 'a', 'c', 'b', 'a'])).toEqual(['a', 'b']);
  expect(findRepeated(['a', 'b'])).toEqual([]);
});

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
