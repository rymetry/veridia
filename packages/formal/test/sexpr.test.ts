import { expect, test } from 'vitest';
import {
  decodeTypedModelValues,
  isSimpleSmtIdentifier,
  parseSExprs,
} from '../src/sexpr.ts';
import type { SmtExpectedSort } from '../src/types.ts';

test('preserves nesting, empty lists and the difference between symbols and literals', () => {
  expect(parseSExprs('\t (a\r\n() ("a" "()" " """)) (b)  ')).toStrictEqual([
    ['a', [], [{ text: 'a' }, { text: '()' }, { text: ' "' }]], ['b'],
  ]);
  expect(parseSExprs('')).toStrictEqual([]);
});

test.each([
  ['(', /不足/], ['())', /過剰/], ['(()', /不足/], [')(', /過剰/],
  [';)', /字句/], ['; ignored', /字句/], ['(a; b)', /字句/], ['"abc', /字句/], ['"""', /字句/],
  ['"a\0b"', /字句/], ['a\0b', /字句/], [' |bad|', /字句/], ['a\\b', /字句/],
] as const)('checks delimiters in %j', (text, error) => {
  expect(() => parseSExprs(text)).toThrow(error);
});

test.each(['x', 'X9', '_a', 'x-1', '-a', 'a~!@$%^&*_=+<>.?/-', 'error', 'unsupported'])(
  'accepts the single identifier %s', (name) => {
    expect(isSimpleSmtIdentifier(name)).toBe(true);
  },
);

test.each([
  '', '1', '9x', '-1', '-1a', 'x y', 'x\n', ' x', 'x;', 'x:', ':keyword', '|x|', '"x"', '(x)',
  '!', '_', 'as', 'BINARY', 'DECIMAL', 'exists', 'HEXADECIMAL', 'forall', 'let',
  'match', 'NUMERAL', 'par', 'STRING', 'true', 'false',
])('rejects %j as a single identifier', (name) => {
  expect(isSimpleSmtIdentifier(name)).toBe(false);
});

const int = { kind: 'int' } as const;
const bool = { kind: 'bool' } as const;
const string = { kind: 'string' } as const;
const color = { kind: 'enum', symbols: ['red', 'blue'] } as const;

test('decodes typed output in order without conflating the names with protocol errors', () => {
  const outputs = [
    { name: 'unsupported', sort: bool }, { name: 'error', sort: int },
    { name: 'tag', sort: string }, { name: 'color', sort: color },
    { name: '__proto__', sort: int },
  ];
  const reply = '((unsupported false)\n(error (- 9007199254740993))\n' +
    '(tag "line 1;\n(reset) ""x""\\u{a}\\u005C\\u{5c}u{41}") (color blue) (__proto__ 0))';
  expect(() => decodeTypedModelValues(reply, outputs)).not.toThrow();
  expect(decodeTypedModelValues(reply, outputs)).toStrictEqual({
    unsupported: { kind: 'bool', value: false },
    error: { kind: 'int', value: '-9007199254740993' },
    tag: { kind: 'string', value: 'line 1;\n(reset) "x"\n\\\\u{41}' },
    color: { kind: 'enum', value: 'blue' },
    ['__proto__']: { kind: 'int', value: '0' },
  });
});

test.each<[SmtExpectedSort, string, string | boolean]>([
  [int, '(- 0)', '0'], [int, '1', '1'], [int, '10', '10'], [bool, 'true', true],
  [string, '""', ''], [string, '"\\u{0}\\u{1F600}\\u{2ffff}"', '\0😀\u{2ffff}'],
  [string, '"\\n"', '\\n'], [color, 'red', 'red'],
])('decodes %j from %s', (sort, text, value) => {
  const decode = () => decodeTypedModelValues('((x ' + text + '))', [{ name: 'x', sort }]);
  expect(decode).not.toThrow();
  expect(decode())
    .toStrictEqual({ x: { kind: sort.kind, value } });
});

test.each([
  '\\u', '\\u0', '\\u{}', '\\u{0', '\\u{g}', '\\u{30000}', '\\u{000000}', '\\u{fffff}',
  'C:\\users\\alice', '\\url', '\\u123', '\\u{00AFG}', '\\u{1234g}', '\\u{0000A0}', '\\U0041',
])(
  'preserves text outside the SMT Unicode escape grammar: %j', (literal) => {
    expect(parseSExprs('"' + literal + '"')).toStrictEqual([{ text: literal }]);
  },
);

test.each<[SmtExpectedSort, string]>([
  [int, 'true'], [int, '1.0'], [int, '1a'], [int, 'a1'], [int, '00'], [int, '-1'],
  [int, '"1"'], [int, '(- "1")'], [int, '(- (- 1))'], [int, '(- -1)'],
  [bool, '0'], [bool, '"true"'], [bool, 'False'], [bool, '(not false)'],
  [string, 'x'], [string, '(str.++ "a" "b")'],
  [color, 'green'], [color, '"blue"'], [color, '(blue)'],
  [{ kind: 'enum', symbols: ['3'] }, '3'], [{ kind: 'enum', symbols: ['true'] }, 'true'],
])('rejects %j bound to %s', (sort, text) => {
  expect(() => decodeTypedModelValues('((x ' + text + '))', [{ name: 'x', sort }]))
    .toThrow(/要求した型/);
});

test.each([
  ['', /1 個/], ['((x 1) (y 2)) (error "bad")', /1 個/], ['unsupported', /個数/],
  ['((x 1))', /個数/], ['((x 1) (y 2) (z 3))', /個数/], ['(error "bad")', /名前と値/],
  ['((y 1) (x 2))', /名前と値/], ['((x 1) (x 2))', /名前と値/], ['(("x" 1) (y 2))', /名前と値/],
  ['((x 1) (y))', /名前と値/], ['((x 1 2) (y 2))', /名前と値/], ['((x (+ 1)) (y 2))', /名前と値/],
] as const)('checks the whole ordered reply %s', (text, error) => {
  expect(() => decodeTypedModelValues(text, [{ name: 'x', sort: int }, { name: 'y', sort: int }]))
    .toThrow(error);
});

test('decodes short and braced escapes exactly once beside literal backslashes', () => {
  expect(parseSExprs('"\\u0041B\\u{A}\\u{4a}\\u{04B}\\u{004c}\\u{0004D}\\u{10000}\\u{20000}\\url""\\u{5c}u0041"'))
    .toStrictEqual([{ text: 'AB\nJKLM\u{10000}\u{20000}\\url"\\u0041' }]);
});
