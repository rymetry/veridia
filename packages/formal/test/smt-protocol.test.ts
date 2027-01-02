import { expect, test, vi } from 'vitest';
import {
  executeQuery,
  exitFrame,
  expandModelValues,
  handshakeFrame,
  NonZ3Error,
  parseHandshake,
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
const query = { id: 'q', script: '(declare-const x Int) (declare-const ok Bool)', outputs };
const check = '(set-option :print-success false)\n(set-option :produce-models true)\n' +
  '(declare-const x Int) (declare-const ok Bool)\n(check-sat)';

function steps(...replies: string[]) {
  const step = vi.fn<Parameters<typeof executeQuery>[1]>();
  for (const reply of replies) step.mockResolvedValueOnce(reply);
  return step;
}

test('retrieves the requested terms only after sat and in the same context', async () => {
  const step = steps('sat', '((x 7) (ok false))');
  await expect(executeQuery(query, step)).resolves.toStrictEqual({
    id: 'q', status: 'sat', values: { x: { kind: 'int', value: '7' }, ok: { kind: 'bool', value: false } },
  });
  expect(step.mock.calls).toStrictEqual([[check, true, 'check'], ['(get-value (x ok))', false, 'value']]);
});

test('keeps the validated identifiers and sorts while awaiting the check', async () => {
  const symbols = ['red', 'blue'];
  const output = { name: 'color', sort: { kind: 'enum', symbols } } as const;
  const requested = [{ ...output }];
  const step = steps('sat', '((color red))');
  const result = executeQuery({ ...query, outputs: requested }, step);
  requested.length = 0;
  symbols.length = 0;
  await expect(result).resolves.toStrictEqual({
    id: 'q', status: 'sat', values: { color: { kind: 'enum', value: 'red' } },
  });
  expect(step.mock.calls).toStrictEqual([[check, true, 'check'], ['(get-value (color))', false, 'value']]);
});

test('ends the query after unsat or sat without outputs', async () => {
  const step = steps('unsat', 'sat', 'sat');
  await expect(executeQuery(query, step)).resolves.toStrictEqual({ id: 'q', status: 'unsat' });
  const withoutValues = { id: 'q', status: 'sat', values: {} };
  await expect(executeQuery({ ...query, outputs: [] }, step)).resolves.toStrictEqual(withoutValues);
  await expect(executeQuery({ ...query, outputs: undefined }, step)).resolves.toStrictEqual(withoutValues);
  expect(step.mock.calls).toStrictEqual([[check, true, 'check'], [check, true, 'check'], [check, true, 'check']]);
});

test.each([['"incomplete (theory)"', 'incomplete (theory)'], ['timeout', 'timeout']])(
  'asks for the unknown reason %s without checking the model', async (reason, expected) => {
    const step = steps('unknown', '(:reason-unknown ' + reason + ')');
    await expect(executeQuery(query, step)).resolves.toStrictEqual({
      id: 'q', status: 'solver_unknown', reason: expected,
    });
    expect(step.mock.calls).toStrictEqual([[check, true, 'check'], ['(get-info :reason-unknown)', false, 'reason']]);
  },
);

test('identifies the failed protocol step in diagnostics', async () => {
  expect(() => parseHandshake('(:name "Z3") (:version "")')).toThrow(/初期応答/);
  expect(() => parseHandshake('(:name "other") (:version "1")')).toThrow(/Z3 以外/);
  await expect(executeQuery(query, steps('unsupported'))).rejects.toThrow(/充足可能性の判定結果/);
  await expect(executeQuery(query, steps('unknown', '(:reason-unknown (x))')))
    .rejects.toThrow(/判定不能の理由/);
});

test.each(['', '"sat"', '(unsat)', 'unsupported', 'sat sat', '(error "bad")', 'sat ; comment'])(
  'rejects a non-atomic or unexpected check response %s', async (reply) => {
    const step = steps(reply);
    await expect(executeQuery(query, step)).rejects.toThrow(SyntaxError);
    expect(step.mock.calls).toStrictEqual([[check, true, 'check']]);
  },
);

test.each(['(:other "x")', '(:reason-unknown)', '(:reason-unknown x y)', '(:reason-unknown (x))', 'x y'])(
  'rejects malformed reason %s', async (reply) => {
    await expect(executeQuery(query, steps('unknown', reply))).rejects.toThrow(SyntaxError);
  },
);

test('passes through transport failures', async () => {
  const failure = new Error('closed');
  const step = steps('sat').mockRejectedValueOnce(failure);
  await expect(executeQuery(query, step)).rejects.toBe(failure);
});

test('accepts declarations, definitions, optimization and session keywords inside strings', async () => {
  const script = [
    '(declare-sort U 0)', '(define-sort S () Int)', '(declare-const x S)', '(declare-fun f (U) U)',
    '(declare-datatype C ((red) (blue)))', '(declare-datatypes () ((D (yes) (no))))',
    '(define-fun g () Int 1)', '(define-fun-rec h ((i Int)) Int i)',
    '(define-funs-rec ((k ((i Int)) Int)) (i))',
    '(assert (= "a;\n(reset) ""(exit)""" "b"))', '(minimize x)', '(maximize g)',
  ].join('\n');
  const step = steps('unsat');
  await expect(executeQuery({ id: 'terms', script }, step))
    .resolves.toStrictEqual({ id: 'terms', status: 'unsat' });
  expect(step.mock.calls).toStrictEqual([
    ['(set-option :print-success false)\n(set-option :produce-models true)\n' + script + '\n(check-sat)', true, 'check'],
  ]);
});

test.each([
  '(include "file")', '(exit)', '(reset)', '(push 1)', '(pop 1)', '(set-option :print-success true)',
  '(echo "ok")', '(check-sat)', '(get-model)', '(get-value (x))', '(assert x y)', '(assert)',
  '(get-info :name)', '(set-logic ALL)', '("assert" true)', '((assert) true)', '()', 'assert',
])('rejects %s before writing any query steps', async (command) => {
  const step = steps('sat');
  await expect(executeQuery({ id: 'q', script: '(assert true)' + command }, step)).rejects.toThrow(/SMT 命令/);
  expect(step.mock.calls).toStrictEqual([]);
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
      outputs: [...outputs, { name: 'tag', sort: { kind: 'string' } }],
    },
    { id: 'smoke-isolation', script: '(declare-const x Bool) (assert (and x (not x)))' },
  ];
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
