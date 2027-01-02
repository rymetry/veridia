import { expect, test, vi } from 'vitest';
import {
  DEFAULT_QUERY_RLIMIT,
  executeQuery,
  exitFrame,
  expandModelValues,
  handshakeFrame,
  NonZ3Error,
  parseHandshake,
  type QueryStep,
  releaseOf,
  SMOKE_QUERIES,
  stepFrame,
  verifySmokeAnswers,
} from '../src/smt-protocol.ts';
import type { QueryAnswer, SmtQuery } from '../src/types.ts';

test('frames a native session with a reset only at the start of a query', () => {
  expect(handshakeFrame('native', 'n:handshake'))
    .toBe('(get-info :name)\n(get-info :version)\n(echo "n:handshake")\n');
  expect(stepFrame('native', 'n:1:check', '(check-sat)', true))
    .toBe('(reset)\n(check-sat)\n(echo "n:1:check")\n');
  expect(stepFrame('native', 'n:1:value', '(get-value (x))', false))
    .toBe('(get-value (x))\n(echo "n:1:value")\n');
  expect(stepFrame('native', 'n:checkpoint', '', false)).toBe('(echo "n:checkpoint")\n');
  expect(exitFrame('native', 'n:exit')).toBe('(echo "n:exit")\n(exit)\n');
});

test('sends one JSON line per wasm frame, including an empty checkpoint', () => {
  expect(handshakeFrame('wasm', 'n:handshake')).toBe('{"op":"handshake","marker":"n:handshake"}\n');
  expect(stepFrame('wasm', 'n:2:check', '(assert (= x "a\nb"))', true))
    .toBe('{"op":"step","reset":true,"smt":"(assert (= x \\"a\\nb\\"))","marker":"n:2:check"}\n');
  expect(stepFrame('wasm', 'n:checkpoint', '', false))
    .toBe('{"op":"step","reset":false,"smt":"","marker":"n:checkpoint"}\n');
  expect(exitFrame('wasm', 'n:exit')).toBe('{"op":"exit","marker":"n:exit"}\n');
});

test.each([
  ['0.0.0', '0.0.0'], ['0.1.0', '0.1.0'], ['5.0.0', '5.0.0'], ['4.15.4', '4.15.4'],
  ['5.5.0', '5.5.0'], ['5.5.0 - build hashcode 1234567890ab', '5.5.0'], ['5.5.10', '5.5.10'],
  ['5.10.0', '5.10.0'], ['10.0.0', '10.0.0'],
  ['5.5.0.1', undefined], ['5.5.0.1 - build fake', undefined], ['5.5.0-rc1', undefined],
  ['5.5.0alpha', undefined], ['5.5.0\n4.15.4', undefined], ['5.5.0\tbuild', undefined],
  ['05.5.0', undefined], ['5.05.0', undefined], ['5.5.00', undefined], ['5.5.01', undefined],
  ['5x5.0', undefined], ['5.5x0', undefined], ['v5.5.0', undefined], ['5.5', undefined],
])('extracts a strict x.y.z release prefix from %j', (version, expected) => {
  expect(releaseOf(version)).toBe(expected);
});

test.each([
  ['4.15.4', false], ['v4.15.4', false], ['v5.5.0', false], ['unknown', false], ['0xabcdef', false],
  ['20240131', false], ['5.5.x', false], ['5.4.2', false], ['5.4.10', false],
  ['5.5.0.1', false], ['5.5.0-rc1', false], ['5.5.0alpha', false], ['5.5.0\n4.15.4', false],
  ['05.5.0', false], ['5.05.0', false], ['5.5.00', false], ['5x5.0', false], ['5.5x0', false],
  ['5.5.0', true], ['5.5.0 - build hashcode 1234567890ab', true], ['5.10.0', true], ['6.0.0', true], ['10.0.0', true],
])('expands repeated strings only while reading values, from Z3 5.5: %s', (version, expands) => {
  expect(expandModelValues('(get-value (x))', version)).toBe(expands
    ? '(set-option :rewriter.max_power_expansion 16777216)\n(get-value (x))\n(set-option :rewriter.max_power_expansion 2)'
    : '(get-value (x))');
});

test('distinguishes the solver name from malformed handshake frames', () => {
  const valid = ' (:name "Z3")\r\n(:version "4")\n';
  expect(() => parseHandshake(valid)).not.toThrow();
  expect(parseHandshake(valid)).toBe('4');
  expect(() => parseHandshake('(:name "z3") (:version "4")')).toThrow(NonZ3Error);
});

test.each([
  '', '(:name "Z3")', '(:version "4") (:name "Z3")', '(:name "Z3") (:version "4") success',
  '(:name "Z3") (:version "  \\u{9}")', '(:name "Z3") (:version "")', '(:name Z3) (:version "4")', '(:name ("Z3")) (:version "4")',
  '(:name "Z3") (:version 4)', '(:name "Z3") (:version ("4"))', '(:name "Z3") (:wrong "4")',
  '(:name "Z3" "x") (:version "4")', '(:name "Z3") (:version "4") ; comment',
])('rejects malformed handshake %s', (reply) => {
  expect(() => parseHandshake(reply)).toThrow(SyntaxError);
});

const outputs = [{ name: 'x', sort: { kind: 'int' } }, { name: 'ok', sort: { kind: 'bool' } }] as const;
const query = { id: 'q', script: '(declare-const x Int) (declare-const ok Bool)', rlimit: 123_456, outputs };

function checks(script: string, rlimit: number): [QueryStep, QueryStep] {
  const header = `(set-option :rlimit ${rlimit})\n(set-option :print-success false)\n` +
    `(set-option :produce-models true)\n(set-option :warning false)\n${script}\n`;
  return [
    {
      suffix: 'check-smt', operation: 'check-sat-using smt', reset: true,
      smt: header + '(check-sat-using smt)',
    },
    { suffix: 'check-sat', operation: 'check-sat', reset: true, smt: header + '(check-sat)' },
  ];
}
const [checkSmt, checkSat] = checks(query.script, 123_456);
const getValue = { suffix: 'value', operation: 'get-value', reset: false, smt: '(get-value (x ok))' };
const getReason = {
  suffix: 'reason', operation: 'get-info :reason-unknown', reset: false, smt: '(get-info :reason-unknown)',
};
const attempts: [prior: string[], sent: QueryStep[]][] = [
  [[], [checkSmt]],
  [['unknown'], [checkSmt, checkSat]],
];

function steps(...replies: string[]) {
  const step = vi.fn<Parameters<typeof executeQuery>[1]>();
  for (const reply of replies) step.mockResolvedValueOnce(reply);
  return step;
}

function sent(step: ReturnType<typeof steps>) {
  return step.mock.calls.map(([request]) => request);
}

test.each(attempts)('retrieves the requested terms in the context that answered sat after %j', async (prior, checked) => {
  const step = steps(...prior, 'sat', '((x 7) (ok false))');
  await expect(executeQuery(query, step)).resolves.toStrictEqual({
    id: 'q', status: 'sat', values: { x: { kind: 'int', value: '7' }, ok: { kind: 'bool', value: false } },
  });
  expect(sent(step)).toStrictEqual([...checked, getValue]);
});

test('keeps the validated identifiers and sorts while awaiting every check', async () => {
  const symbols = ['red', 'blue'];
  const output = { name: 'color', sort: { kind: 'enum', symbols } } as const;
  const requested = [{ ...output }];
  const step = steps('unknown', 'sat', '((color red))');
  const result = executeQuery({ ...query, outputs: requested }, step);
  requested.length = 0;
  symbols.length = 0;
  await expect(result).resolves.toStrictEqual({
    id: 'q', status: 'sat', values: { color: { kind: 'enum', value: 'red' } },
  });
  expect(sent(step)).toStrictEqual([checkSmt, checkSat, { ...getValue, smt: '(get-value (color))' }]);
});

test.each(attempts)('ends the query after unsat or sat without outputs following %j', async (prior, checked) => {
  const withoutValues = { id: 'q', status: 'sat', values: {} };
  for (const [request, reply, answer] of [
    [query, 'unsat', { id: 'q', status: 'unsat' }],
    [{ ...query, outputs: [] }, 'sat', withoutValues],
    [{ ...query, outputs: undefined }, 'sat', withoutValues],
  ] as const) {
    const step = steps(...prior, reply);
    await expect(executeQuery(request, step)).resolves.toStrictEqual(answer);
    expect(sent(step)).toStrictEqual(checked);
  }
});

test.each([['"incomplete (theory)"', 'incomplete (theory)'], ['timeout', 'timeout']])(
  'asks for the unknown reason %s only after both commands fail to decide', async (reason, expected) => {
    const step = steps('unknown', 'unknown', '(:reason-unknown ' + reason + ')');
    await expect(executeQuery(query, step)).resolves.toStrictEqual({
      id: 'q', status: 'solver_unknown', reason: expected,
    });
    expect(sent(step)).toStrictEqual([checkSmt, checkSat, getReason]);
  },
);

test('identifies the failed protocol step in diagnostics', async () => {
  expect(() => parseHandshake('(:name "Z3") (:version "")')).toThrow(/初期応答/);
  expect(() => parseHandshake('(:name "other") (:version "1")')).toThrow(/Z3 以外/);
  await expect(executeQuery(query, steps('unsupported'))).rejects.toThrow(/充足可能性の判定結果/);
  await expect(executeQuery(query, steps('unknown', 'unsupported'))).rejects.toThrow(/充足可能性の判定結果/);
  await expect(executeQuery(query, steps('unknown', 'unknown', '(:reason-unknown (x))')))
    .rejects.toThrow(/判定不能の理由/);
});

const invalidChecks = ['', '"sat"', '(unsat)', 'unsupported', 'sat sat', '(error "bad")', 'sat ; comment', '(unknown)'];
test.each(attempts.flatMap(([prior, checked]) => invalidChecks.map((reply) => ({ prior, checked, reply }))))(
  'stops at a non-atomic or unexpected check response $reply after $prior', async ({ prior, checked, reply }) => {
    const step = steps(...prior, reply);
    await expect(executeQuery(query, step)).rejects.toThrow(SyntaxError);
    expect(sent(step)).toStrictEqual(checked);
  },
);

test.each(attempts)('rejects a malformed model without another check after %j', async (prior, checked) => {
  const step = steps(...prior, 'sat', '((x 7))');
  await expect(executeQuery(query, step)).rejects.toThrow(/モデル値/);
  expect(sent(step)).toStrictEqual([...checked, getValue]);
});

test.each(['(:other "x")', '(:reason-unknown)', '(:reason-unknown x y)', '(:reason-unknown (x))', 'x y'])(
  'rejects malformed reason %s', async (reply) => {
    const step = steps('unknown', 'unknown', reply);
    await expect(executeQuery(query, step)).rejects.toThrow(SyntaxError);
    expect(sent(step)).toStrictEqual([checkSmt, checkSat, getReason]);
  },
);

test.each([
  [[], [checkSmt]],
  [['unknown'], [checkSmt, checkSat]],
  [['sat'], [checkSmt, getValue]],
  [['unknown', 'unknown'], [checkSmt, checkSat, getReason]],
])('passes through transport failures after %j', async (replies, expected) => {
  const failure = new Error('closed');
  const step = steps(...replies).mockRejectedValueOnce(failure);
  await expect(executeQuery(query, step)).rejects.toBe(failure);
  expect(sent(step)).toStrictEqual(expected);
});

test.each([1, 4_294_967_295])('sends the rlimit boundary %i with both checks', async (rlimit) => {
  const step = steps('unknown', 'unsat');
  await expect(executeQuery({ ...query, rlimit }, step)).resolves.toStrictEqual({ id: 'q', status: 'unsat' });
  expect(sent(step)).toStrictEqual(checks(query.script, rlimit));
});

test.each<unknown>([
  0, -0, -1, 1.5, 4_294_967_296, Number.NaN, Infinity, -Infinity, '1000', 1_000n, null, undefined,
])('rejects rlimit %s before writing any query steps', async (rlimit) => {
  const step = steps('sat');
  const result = executeQuery({ ...query, rlimit: rlimit as number }, step);
  await expect(result).rejects.toThrow(SyntaxError);
  await expect(result).rejects.toThrow(/rlimit/);
  expect(sent(step)).toStrictEqual([]);
});

test('accepts declarations, non-recursive definitions and session keywords inside strings', async () => {
  const script = [
    '(declare-sort U 0)', '(define-sort S () Int)', '(declare-const x S)', '(declare-fun f (U) U)',
    '(declare-datatype C ((red) (blue)))', '(declare-datatypes () ((D (yes) (no))))',
    '(define-fun g () Int 1)', '(assert (= "a;\n(reset) ""(exit)""" "b"))',
  ].join('\n');
  const step = steps('unsat');
  await expect(executeQuery({ id: 'terms', script, rlimit: 77 }, step))
    .resolves.toStrictEqual({ id: 'terms', status: 'unsat' });
  expect(sent(step)).toStrictEqual([checks(script, 77)[0]]);
});

test.each([
  '(include "file")', '(exit)', '(reset)', '(push 1)', '(pop 1)', '(set-option :print-success true)',
  '(set-option :rlimit 1)', '(set-option :warning true)',
  '(echo "ok")', '(check-sat)', '(check-sat-using smt)', '(get-model)', '(get-value (x))', '(assert x y)', '(assert)',
  '(minimize x)', '(maximize x)', '(define-fun-rec h ((i Int)) Int i)', '(define-funs-rec ((k ((i Int)) Int)) (i))',
  '(get-info :name)', '(set-logic ALL)', '("assert" true)', '((assert) true)', '()', 'assert',
])('rejects %s before writing any query steps', async (command) => {
  const step = steps('sat');
  await expect(executeQuery({ id: 'q', script: '(assert true)' + command, rlimit: 1 }, step)).rejects.toThrow(/SMT 命令/);
  expect(sent(step)).toStrictEqual([]);
});

test.each(['x', 'a b', 'x)) (exit) ((', '(f y)', '0', '-1', '|a|', 'a\n'])(
  'rejects duplicate or unsafe output name %j before sending the query', async (name) => {
    const step = steps('unsat');
    const bad = { ...query, outputs: [outputs[0], { name, sort: outputs[1].sort }] };
    await expect(executeQuery(bad, step)).rejects.toThrow(/識別子/);
    expect(step.mock.calls).toStrictEqual([]);
  },
);

const sat = {
  id: 'smoke-sat', status: 'sat',
  values: {
    x: { kind: 'int', value: '42' }, ok: { kind: 'bool', value: true },
    tag: { kind: 'string', value: 'veridia' },
  },
} as const;
const isolation = { id: 'smoke-isolation', status: 'unsat' } as const;

test('smoke checks a concrete mixed model then redeclares the same identifier', () => {
  const expected: readonly SmtQuery[] = [
    {
      id: 'smoke-sat',
      script: '(declare-const x Int) (declare-const ok Bool) (declare-const tag String) ' +
        '(assert (= x 42)) (assert ok) (assert (= tag "veridia"))',
      rlimit: DEFAULT_QUERY_RLIMIT,
      outputs: [...outputs, { name: 'tag', sort: { kind: 'string' } }],
    },
    {
      id: 'smoke-isolation', script: '(declare-const x Bool) (assert (and x (not x)))',
      rlimit: DEFAULT_QUERY_RLIMIT,
    },
  ];
  expect(DEFAULT_QUERY_RLIMIT).toBe(1_000_000);
  expect(SMOKE_QUERIES).toStrictEqual(expected);
  expect(verifySmokeAnswers([sat, isolation])).toBe('ready');
  expect(verifySmokeAnswers([{ id: sat.id, status: 'solver_unknown' }, isolation])).toBe('solver_unknown');
  expect(verifySmokeAnswers([sat, { id: isolation.id, status: 'solver_unknown' }])).toBe('solver_unknown');
});

test('rejects incomplete, reordered or inconsistent smoke answers', () => {
  const { x, ok, tag } = sat.values;
  const invalid: QueryAnswer[][] = [
    [sat], [sat, isolation, isolation], [isolation, sat],
    [{ ...sat, id: 'wrong' }, isolation], [sat, { ...isolation, id: 'wrong' }],
    [{ id: sat.id, status: 'unsat' }, isolation], [sat, { ...sat, id: isolation.id }],
    [{ ...sat, values: { x, ok, tag, other: x } }, isolation],
    [{ ...sat, values: { x, ok, other: tag } }, isolation],
    [{ ...sat, values: { x, other: ok, tag } }, isolation],
    [{ ...sat, values: { other: x, ok, tag } }, isolation],
    [{ ...sat, values: { x: { kind: 'string', value: '42' }, ok, tag } }, isolation],
    [{ ...sat, values: { x: { kind: 'int', value: '41' }, ok, tag } }, isolation],
    [{ ...sat, values: { x, ok: { kind: 'bool', value: false }, tag } }, isolation],
    [{ ...sat, values: { x, ok, tag: { kind: 'enum', value: 'veridia' } } }, isolation],
    [{ ...sat, values: { x, ok, tag: { kind: 'string', value: 'other' } } }, isolation],
  ];
  expect(invalid.length).toBeGreaterThan(0);
  for (const answers of invalid) expect(verifySmokeAnswers(answers)).toBe('protocol_error');
});
