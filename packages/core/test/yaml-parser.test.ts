import { spawnSync } from 'node:child_process';
import { describe, expect, test, vi } from 'vitest';
import {
  isExactSafeIntegerSource,
  parseFrontmatterBytes,
  parseYamlBytes,
  type YamlDocument,
} from '../src/yaml-parser.ts';

function toBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function linesRecord(doc: YamlDocument): Record<string, number> {
  return Object.fromEntries(doc.lines);
}

describe('parseYamlBytes: valid documents', () => {
  test('parses nested maps, sequences, flow collections, and core schema scalars with exact 1-based line numbers', () => {
    const yaml = [
      'schemaVersion: 1',
      'featureId: FEAT-billing-coupon',
      'active: true',
      'disabled: false',
      'ratio: 3.5',
      'emptyValue:',
      'explicitNull: null',
      'tildeNull: ~',
      'quotedDigits: "00123"',
      'isoDate: 2027-03-31',
      'isoDateTime: 2027-01-15T09:00:00+09:00',
      'yaml12Literal: yes',
      'yaml12No: no',
      'yaml12On: on',
      'yaml12Off: off',
      'leadingZeroInt: 010',
      'plainInt: 123',
      'emptyMap: {}',
      'emptySeq: []',
      'flowMap: { 1: first, 2: second }',
      'requirements:',
      '  - id: SPEC-bill-01',
      '    tags: [alpha, beta]',
      '  - id: SPEC-bill-02',
      '    tags: []',
      '',
    ].join('\n');

    const result = parseYamlBytes(toBytes(yaml));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.document.value).toEqual({
      schemaVersion: 1,
      featureId: 'FEAT-billing-coupon',
      active: true,
      disabled: false,
      ratio: 3.5,
      emptyValue: null,
      explicitNull: null,
      tildeNull: null,
      quotedDigits: '00123',
      isoDate: '2027-03-31',
      isoDateTime: '2027-01-15T09:00:00+09:00',
      yaml12Literal: 'yes',
      yaml12No: 'no',
      yaml12On: 'on',
      yaml12Off: 'off',
      leadingZeroInt: 10,
      plainInt: 123,
      emptyMap: {},
      emptySeq: [],
      flowMap: { '1': 'first', '2': 'second' },
      requirements: [
        { id: 'SPEC-bill-01', tags: ['alpha', 'beta'] },
        { id: 'SPEC-bill-02', tags: [] },
      ],
    });
    expect(linesRecord(result.document)).toEqual({
      '': 1,
      '/schemaVersion': 1,
      '/featureId': 2,
      '/active': 3,
      '/disabled': 4,
      '/ratio': 5,
      '/emptyValue': 6,
      '/explicitNull': 7,
      '/tildeNull': 8,
      '/quotedDigits': 9,
      '/isoDate': 10,
      '/isoDateTime': 11,
      '/yaml12Literal': 12,
      '/yaml12No': 13,
      '/yaml12On': 14,
      '/yaml12Off': 15,
      '/leadingZeroInt': 16,
      '/plainInt': 17,
      '/emptyMap': 18,
      '/emptySeq': 19,
      '/flowMap': 20,
      '/flowMap/1': 20,
      '/flowMap/2': 20,
      '/requirements': 21,
      '/requirements/0': 22,
      '/requirements/0/id': 22,
      '/requirements/0/tags': 23,
      '/requirements/0/tags/0': 23,
      '/requirements/0/tags/1': 23,
      '/requirements/1': 24,
      '/requirements/1/id': 24,
      '/requirements/1/tags': 25,
    });
  });

  test('preserves block scalars, Unicode text, UTF-8 BOM, and CRLF line numbers', () => {
    const yaml = [
      'title: カート割引クーポン・送料計算',
      'counterexample: |',
      '  {"subtotal": 5000, "discountRate": 5}',
      'note: |-',
      '  末尾改行なし',
      'summary: >',
      '  first line',
      '  second line',
      '',
    ].join('\r\n');
    const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
    const payload = toBytes(yaml);
    const withBom = new Uint8Array(bom.length + payload.length);
    withBom.set(bom, 0);
    withBom.set(payload, bom.length);

    const result = parseYamlBytes(withBom);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.document.value).toEqual({
      title: 'カート割引クーポン・送料計算',
      counterexample: '{"subtotal": 5000, "discountRate": 5}\n',
      note: '末尾改行なし',
      summary: 'first line second line\n',
    });
    expect(linesRecord(result.document)).toEqual({
      '': 1,
      '/title': 1,
      '/counterexample': 2,
      '/note': 4,
      '/summary': 6,
    });
  });

  test('escapes ~ as ~0 and / as ~1 in RFC 6901 JSON Pointer keys without double-escaping', () => {
    const yaml = [
      'inputHashes:',
      '  qa/features/billing.yaml: hash-a',
      '  tilde~key: hash-b',
      '  a~1/b~0: hash-c',
      '  "": empty-quoted',
      '  "null": null-quoted',
      '  "~": tilde-quoted',
      '',
    ].join('\n');

    const result = parseYamlBytes(toBytes(yaml));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.document.value).toEqual({
      inputHashes: {
        'qa/features/billing.yaml': 'hash-a',
        'tilde~key': 'hash-b',
        'a~1/b~0': 'hash-c',
        '': 'empty-quoted',
        null: 'null-quoted',
        '~': 'tilde-quoted',
      },
    });
    expect(linesRecord(result.document)).toEqual({
      '': 1,
      '/inputHashes': 1,
      '/inputHashes/qa~1features~1billing.yaml': 2,
      '/inputHashes/tilde~0key': 3,
      '/inputHashes/a~01~1b~00': 4,
      '/inputHashes/': 5,
      '/inputHashes/null': 6,
      '/inputHashes/~0': 7,
    });
  });

  test('records root line accurately after leading comments or explicit single-document markers', () => {
    const withComments = parseYamlBytes(toBytes('# comment 1\n\n# comment 2\nvalue: 42\n'));
    expect(withComments.ok).toBe(true);
    if (withComments.ok) {
      expect(withComments.document.value).toEqual({ value: 42 });
      expect(linesRecord(withComments.document)).toEqual({ '': 4, '/value': 4 });
    }

    const withMarkers = parseYamlBytes(toBytes('---\nkey: ok\n...\n'));
    expect(withMarkers.ok).toBe(true);
    if (withMarkers.ok) {
      expect(withMarkers.document.value).toEqual({ key: 'ok' });
      expect(linesRecord(withMarkers.document)).toEqual({ '': 2, '/key': 2 });
    }

    const flowImplicitNull = parseYamlBytes(toBytes('{ onlyKey }\n'));
    expect(flowImplicitNull.ok).toBe(true);
    if (flowImplicitNull.ok) {
      expect(flowImplicitNull.document.value).toEqual({ onlyKey: null });
      expect(linesRecord(flowImplicitNull.document)).toEqual({ '': 1, '/onlyKey': 1 });
    }
  });

  test('preserves __proto__, constructor, and toString as own properties without polluting Object.prototype', () => {
    const yaml = [
      '__proto__:',
      '  polluted: true',
      'constructor: custom-ctor',
      'toString: custom-str',
      '',
    ].join('\n');

    const result = parseYamlBytes(toBytes(yaml));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const record = result.document.value as Record<string, unknown>;
    expect(Object.getPrototypeOf(record)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.hasOwn(record, '__proto__')).toBe(true);
    expect(Object.hasOwn(record, 'constructor')).toBe(true);
    expect(Object.hasOwn(record, 'toString')).toBe(true);
    expect(Object.keys(record)).toEqual(['__proto__', 'constructor', 'toString']);
    expect(Object.getOwnPropertyDescriptor(record, '__proto__')?.value).toEqual({ polluted: true });
    expect(record['constructor']).toBe('custom-ctor');
    expect(record['toString']).toBe('custom-str');
    expect(linesRecord(result.document)).toEqual({
      '': 1,
      '/__proto__': 1,
      '/__proto__/polluted': 2,
      '/constructor': 3,
      '/toString': 4,
    });
  });

  test('resolves aliases within expansion limit, supports diamond reuse and anchor redefinition', () => {
    const yaml = [
      'defaults: &def',
      '  role: viewer',
      'first: *def',
      'second: *def',
      'scalar1: &v one',
      'copy1: *v',
      'scalar2: &v two',
      'copy2: *v',
      '',
    ].join('\n');

    const result = parseYamlBytes(toBytes(yaml));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const value = result.document.value as Record<string, unknown>;
    expect(value).toEqual({
      defaults: { role: 'viewer' },
      first: { role: 'viewer' },
      second: { role: 'viewer' },
      scalar1: 'one',
      copy1: 'one',
      scalar2: 'two',
      copy2: 'two',
    });
    expect(value['first']).not.toBe(value['defaults']);
    expect(value['first']).not.toBe(value['second']);
    expect(linesRecord(result.document)).toEqual({
      '': 1,
      '/defaults': 1,
      '/defaults/role': 2,
      '/first': 3,
      '/first/role': 2,
      '/second': 4,
      '/second/role': 2,
      '/scalar1': 5,
      '/copy1': 6,
      '/scalar2': 7,
      '/copy2': 8,
    });
  });

  test('accepts exactly 100 alias expansions (at boundary)', () => {
    const refs = Array.from({ length: 100 }, () => '*a').join(', ');
    const yaml = `seed: &a 7\nitems: [${refs}]\n`;

    const result = parseYamlBytes(toBytes(yaml));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const value = result.document.value as { seed: number; items: number[] };
    expect(value.seed).toBe(7);
    expect(value.items).toHaveLength(100);
    expect(value.items.every((item) => item === 7)).toBe(true);
  });

  test('accepts directive-like comments, strings at column 0 inside document body, and explicit root scalars', () => {
    const commentWithYaml = parseYamlBytes(toBytes('# %YAML 1.1\na: 1\n'));
    expect(commentWithYaml.ok).toBe(true);
    if (commentWithYaml.ok) {
      expect(commentWithYaml.document.value).toEqual({ a: 1 });
      expect(linesRecord(commentWithYaml.document)).toEqual({ '': 2, '/a': 2 });
    }

    const commentWithTag = parseYamlBytes(toBytes('# %TAG !x! tag:example.com,2026:\na: 1\n'));
    expect(commentWithTag.ok).toBe(true);
    if (commentWithTag.ok) {
      expect(commentWithTag.document.value).toEqual({ a: 1 });
      expect(linesRecord(commentWithTag.document)).toEqual({ '': 2, '/a': 2 });
    }

    const directiveStrings = parseYamlBytes(
      toBytes('a: "%YAML 1.2"\nb: "%TAG !x! tag:example.com,2026:"\n'),
    );
    expect(directiveStrings.ok).toBe(true);
    if (directiveStrings.ok) {
      expect(directiveStrings.document.value).toEqual({
        a: '%YAML 1.2',
        b: '%TAG !x! tag:example.com,2026:',
      });
    }

    const blockScalarTagAtCol0 = parseYamlBytes(toBytes('|\n%TAG !x! tag:example.com,2026:\n'));
    expect(blockScalarTagAtCol0.ok).toBe(true);
    if (blockScalarTagAtCol0.ok) {
      expect(blockScalarTagAtCol0.document.value).toBe('%TAG !x! tag:example.com,2026:\n');
      expect(linesRecord(blockScalarTagAtCol0.document)).toEqual({ '': 1 });
    }

    const quotedScalarTagAtCol0 = parseYamlBytes(
      toBytes('"line1\n%TAG !x! tag:example.com,2026:\nline3"\n'),
    );
    expect(quotedScalarTagAtCol0.ok).toBe(true);
    if (quotedScalarTagAtCol0.ok) {
      expect(quotedScalarTagAtCol0.document.value).toBe(
        'line1 %TAG !x! tag:example.com,2026: line3',
      );
      expect(linesRecord(quotedScalarTagAtCol0.document)).toEqual({ '': 1 });
    }

    const explicitNull = parseYamlBytes(toBytes('null\n'));
    expect(explicitNull.ok).toBe(true);
    if (explicitNull.ok) {
      expect(explicitNull.document.value).toBeNull();
      expect(linesRecord(explicitNull.document)).toEqual({ '': 1 });
    }

    const emptyQuotedString = parseYamlBytes(toBytes('""\n'));
    expect(emptyQuotedString.ok).toBe(true);
    if (emptyQuotedString.ok) {
      expect(emptyQuotedString.document.value).toBe('');
      expect(linesRecord(emptyQuotedString.document)).toEqual({ '': 1 });
    }

    const rootPlainString = parseYamlBytes(toBytes('hello\n'));
    expect(rootPlainString.ok).toBe(true);
    if (rootPlainString.ok) {
      expect(rootPlainString.document.value).toBe('hello');
      expect(linesRecord(rootPlainString.document)).toEqual({ '': 1 });
    }
  });

  test('produces deterministic results across repeated invocations', () => {
    const bytes = toBytes('a: 1\nb:\n  - x\n  - y\n');
    const first = parseYamlBytes(bytes);
    const second = parseYamlBytes(bytes);
    expect(second).toEqual(first);
  });
});

describe('parseYamlBytes: rejections', () => {
  test.each([
    ['truncated UTF-8 multibyte sequence', new Uint8Array([0x61, 0x3a, 0x20, 0xe3, 0x81])],
    ['invalid UTF-8 lead byte', new Uint8Array([0xff, 0xfe])],
    ['stray continuation byte', new Uint8Array([0x80])],
  ])('rejects invalid UTF-8 (%s) with line: null without throwing', (_, bytes) => {
    const result = parseYamlBytes(bytes);
    expect(result).toEqual({
      ok: false,
      line: null,
      message: expect.stringContaining('UTF-8'),
    });
  });

  test.each([
    ['empty input', toBytes('')],
    ['whitespace only', toBytes('   \n\t \n')],
    ['comment only', toBytes('# first comment\n# second comment\n')],
    ['UTF-8 BOM only', new Uint8Array([0xef, 0xbb, 0xbf])],
    ['doc-start marker only', toBytes('---\n')],
    ['doc-start marker with comment only', toBytes('---\n# only comment\n')],
    ['doc-end marker only', toBytes('...\n')],
  ])('rejects empty content (%s) with line: 1', (_, bytes) => {
    const result = parseYamlBytes(bytes);
    expect(result).toEqual({
      ok: false,
      line: 1,
      message: expect.stringContaining('空'),
    });
  });

  test.each([
    ['explicit markers', '---\na: 1\n---\nb: 2\n', 3],
    ['implicit first document', 'a: 1\n---\nb: 2\n', 2],
    ['doc-end followed by second document', 'a: 1\n...\nb: 2\n', 3],
    ['trailing empty second document', 'a: 1\n---\n', 2],
  ])('rejects multiple YAML documents (%s) at the 2nd document line', (_, yaml, expectedLine) => {
    const result = parseYamlBytes(toBytes(yaml));
    expect(result).toEqual({
      ok: false,
      line: expectedLine,
      message: expect.stringContaining('複数'),
    });
  });

  test.each([
    ['%YAML 1.1 with yes trap', '%YAML 1.1\n---\nflag: yes\n', 1, '%YAML'],
    ['%YAML 1.2', '%YAML 1.2\n---\na: 1\n', 1, '%YAML'],
    ['%YAML 1.2 after comment', '# comment\n%YAML 1.2\n---\na: 1\n', 2, '%YAML'],
    ['%YAML 1.2 after comment mentioning %YAML', '# %YAML 1.1\n%YAML 1.2\n---\na: 1\n', 2, '%YAML'],
    ['%YAML directive only', '%YAML 1.2\n', 1, '%YAML'],
    ['%TAG custom handle', '%TAG !x! tag:example.com,2026:\n---\na: 1\n', 1, '%TAG'],
    ['%TAG primary handle', '%TAG ! tag:example.com,2026:\n---\na: 1\n', 1, '%TAG'],
    ['%TAG default handle redefined to default URI', '%TAG !! tag:yaml.org,2002:\n---\na: 1\n', 1, '%TAG'],
    ['%TAG after comment', '# comment\n%TAG !x! tag:example.com,2026:\n---\na: 1\n', 2, '%TAG'],
    [
      '%TAG after comment mentioning %TAG',
      '# %TAG !x! tag:example.com,2026:\n%TAG !x! tag:example.com,2026:\n---\na: 1\n',
      2,
      '%TAG',
    ],
    ['%TAG directive only', '%TAG !x! tag:example.com,2026:\n', 1, '%TAG'],
  ])('rejects explicit directive (%s)', (_, yaml, expectedLine, expectedToken) => {
    const result = parseYamlBytes(toBytes(yaml));
    expect(result).toEqual({
      ok: false,
      line: expectedLine,
      message: expect.stringContaining(expectedToken),
    });
  });

  test.each([
    ['unknown directive before document', '%CUSTOM arg\n---\na: 1\n', 'CUSTOM'],
    ['unknown directive in empty stream', '%CUSTOM arg\n', 'CUSTOM'],
    ['unknown %YAMLfoo directive', '%YAMLfoo\n---\na: 1\n', 'YAMLfoo'],
    ['unknown %TAGfoo directive', '%TAGfoo\n---\na: 1\n', 'TAGfoo'],
    ['unknown directive mentioning %YAML in arguments', '%CUSTOM %YAML 1.2\n---\na: 1\n', 'CUSTOM'],
    ['unknown directive mentioning %TAG in arguments', '%CUSTOM %TAG ! x\n---\na: 1\n', 'CUSTOM'],
  ])(
    'rejects unknown directives with fixed message without leaking directive text or warning output (%s)',
    (_, yaml, secretText) => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const emitSpy = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
      try {
        const result = parseYamlBytes(toBytes(yaml));
        expect(result).toEqual({
          ok: false,
          line: 1,
          message: 'YAML ディレクティブは許可されていません',
        });
        if (!result.ok) expect(result.message).not.toContain(secretText);
        expect(warnSpy).not.toHaveBeenCalled();
        expect(emitSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
        emitSpy.mockRestore();
      }
    },
  );

  test('reports the earliest violation across warnings, errors, and explicit tags', () => {
    const earlierWarning = parseYamlBytes(toBytes('%CUSTOM opt\n---\na: !<> 1\na: 2\n'));
    expect(earlierWarning).toEqual({
      ok: false,
      line: 1,
      message: 'YAML ディレクティブは許可されていません',
    });

    const earlierDuplicate = parseYamlBytes(toBytes('a: 1\na: 2\nb: !custom 3\n'));
    expect(earlierDuplicate).toEqual({
      ok: false,
      line: 2,
      message: 'マッピングのキーが重複しています',
    });

    const earlierWarningBeforeYaml = parseYamlBytes(
      toBytes('%CUSTOM opt\n%YAML 1.2\n---\na: !<> 1\na: 2\n'),
    );
    expect(earlierWarningBeforeYaml).toEqual({
      ok: false,
      line: 1,
      message: 'YAML ディレクティブは許可されていません',
    });

    const earlierWarningEmptyStream = parseYamlBytes(toBytes('%CUSTOM opt\n%YAML 1.2\n'));
    expect(earlierWarningEmptyStream).toEqual({
      ok: false,
      line: 1,
      message: 'YAML ディレクティブは許可されていません',
    });

    const earlierYamlBeforeWarning = parseYamlBytes(toBytes('%YAML 1.2\n%CUSTOM opt\n---\na: 1\n'));
    expect(earlierYamlBeforeWarning).toEqual({
      ok: false,
      line: 1,
      message: '%YAML ディレクティブは許可されていません',
    });

    const earlierDupBeforeSecondDoc = parseYamlBytes(toBytes('a: 1\na: 2\n---\nb: 3\n'));
    expect(earlierDupBeforeSecondDoc).toEqual({
      ok: false,
      line: 2,
      message: 'マッピングのキーが重複しています',
    });

    const earlierUndefinedAliasBeforeTag = parseYamlBytes(toBytes('a: *missing\nb: !!str x\n'));
    expect(earlierUndefinedAliasBeforeTag).toEqual({
      ok: false,
      line: 1,
      message: '未定義のエイリアスは参照できません',
    });

    const earlierUndefinedAliasBeforeSecondDoc = parseYamlBytes(
      toBytes('a: *missing\n---\nb: 2\n'),
    );
    expect(earlierUndefinedAliasBeforeSecondDoc).toEqual({
      ok: false,
      line: 1,
      message: '未定義のエイリアスは参照できません',
    });

    const earlierSecondDocBeforeTag = parseYamlBytes(toBytes('a: 1\n---\nb: !!str x\n'));
    expect(earlierSecondDocBeforeTag).toEqual({
      ok: false,
      line: 2,
      message: '複数の YAML ドキュメントは許可されていません',
    });

    const earlierUndefinedAliasBeforeBrokenSecondDoc = parseYamlBytes(
      toBytes('a: *missing\n---\n[1, 2\n'),
    );
    expect(earlierUndefinedAliasBeforeBrokenSecondDoc).toEqual({
      ok: false,
      line: 1,
      message: '未定義のエイリアスは参照できません',
    });

    const sameOffsetErrors = parseYamlBytes(toBytes('a: [1,\n2]\n'));
    expect(sameOffsetErrors).toEqual({
      ok: false,
      line: 2,
      message: 'YAML 構文エラー（BAD_INDENT）',
    });
  });

  test('reports document syntax errors without running semantic AST walk on broken document', () => {
    const syntaxErrorInFirstDocSkipsSemanticWalk = parseYamlBytes(
      toBytes('a: *missing\nb: 1\nb: 2\n'),
    );
    expect(syntaxErrorInFirstDocSkipsSemanticWalk).toEqual({
      ok: false,
      line: 3,
      message: 'マッピングのキーが重複しています',
    });
  });

  test('returns yaml_syntax without stack overflow on deeply nested YAML (depth = 7200)', () => {
    const deep = `schemaVersion: 1\nextra: ${'['.repeat(7200)}1${']'.repeat(7200)}\n`;
    const result = parseYamlBytes(toBytes(deep));
    expect(result).toEqual({
      ok: false,
      line: 2,
      message: 'YAML 構文エラー（RESOURCE_EXHAUSTION）',
    });
  });

  test('child process emits no stderr warnings or secret leaks on malformed YAML', () => {
    const parserEntry = new URL('../src/yaml-parser.ts', import.meta.url).href;
    const samples = [
      '%CUSTOM secret-directive-token\n---\na: 1\n',
      'a: !secret-tag-token 1\n',
      '%YAML 1.1\n---\na: secret-yaml-token\n',
      'secret-dup-key: 1\nsecret-dup-key: 2\n',
    ];
    const probe = spawnSync(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--experimental-strip-types',
        '--input-type=module',
        '-e',
        `import { parseYamlBytes } from ${JSON.stringify(parserEntry)};
const samples = ${JSON.stringify(samples)};
const results = samples.map((s) => parseYamlBytes(new TextEncoder().encode(s)));
process.stdout.write(JSON.stringify(results));`,
      ],
      {
        env: { ...process.env, LOG_STREAM: '1', LOG_TOKENS: '1' },
        encoding: 'utf8',
      },
    );
    expect({ status: probe.status, stderr: probe.stderr }).toEqual({ status: 0, stderr: '' });
    const parsed = JSON.parse(probe.stdout) as readonly {
      ok: boolean;
      line: number | null;
      message: string;
    }[];
    expect(parsed).toEqual([
      { ok: false, line: 1, message: 'YAML ディレクティブは許可されていません' },
      { ok: false, line: 1, message: '明示的なタグは許可されていません' },
      { ok: false, line: 1, message: '%YAML ディレクティブは許可されていません' },
      { ok: false, line: 2, message: 'マッピングのキーが重複しています' },
    ]);
    for (const item of parsed) {
      expect(item.message).not.toContain('secret-');
    }
  });

  test.each([
    ['bad indentation', 'parent:\n  child: 1\n misaligned: 2\n', 3],
    ['unclosed flow bracket', 'a: 1\nb: [1, 2', 2],
    ['unclosed double quote', 'a: "unterminated', 1],
    ['tab indentation', 'a:\n\tb: 1\n', 2],
    ['strict mode multiline flow sequence implicit key', '[ a\n  b: 1 ]\n', 1],
    ['strict mode implicit key over 1024 chars', `${'a'.repeat(1025)}: 1\n`, 1],
  ])('rejects YAML syntax error as single-line message (%s)', (_, yaml, expectedLine) => {
    const result = parseYamlBytes(toBytes(yaml));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.line).toBe(expectedLine);
      expect(result.message.length).toBeGreaterThan(0);
      expect(result.message).not.toContain('\n');
    }
  });

  test.each([
    ['block map same key', 'a: 1\na: 2\n', 2],
    ['block map numeric vs string key', '1: a\n"1": b\n', 2],
    ['flow map numeric vs string key', '{ 1: a, "1": b }\n', 1],
    ['nested map duplicate key', 'outer:\n  inner:\n    k: 1\n    k: 2\n', 4],
    ['duplicate __proto__ key', '__proto__: 1\n__proto__: 2\n', 2],
  ])('rejects duplicate mapping keys (%s)', (_, yaml, expectedLine) => {
    const result = parseYamlBytes(toBytes(yaml));
    expect(result).toEqual({
      ok: false,
      line: expectedLine,
      message: expect.stringMatching(/unique|重複/i),
    });
  });

  test.each([
    ['local custom tag', 'a: 1\nb: !custom foo\n', 2, '!custom'],
    ['!!binary tag', 'a: !!binary R0lGODlh\n', 1, '!!binary'],
    ['!!timestamp tag', 'a: !!timestamp 2027-01-01\n', 1, '!!timestamp'],
    ['!!omap tag', 'a: !!omap [ a: 1 ]\n', 1, '!!omap'],
    ['!!set tag', 'a: !!set { a: null }\n', 1, '!!set'],
    ['verbatim tag', 'a: !<tag:example.com,2026:x> 1\n', 1, 'example.com'],
    ['explicit standard !!str tag on value', 'a: 1\nb: !!str 123\n', 2, '!!str'],
    ['non-specific ! tag', 'a: ! 123\n', 1, '123'],
    ['explicit !!str tag on key', '!!str a: 1\n', 1, '!!str'],
    ['explicit !!map tag on root mapping', '!!map\na: 1\n', 1, '!!map'],
    ['explicit !!seq tag on sequence', 'items: !!seq [1, 2]\n', 1, '!!seq'],
    ['explicit !!str tag on empty plain root scalar', '---\n!!str\n', 2, '!!str'],
    ['explicit !!null tag on empty quoted root scalar', '!!null ""\n', 1, '!!null'],
    ['empty verbatim tag on value', 'schemaVersion: !<> 1\n', 1, '!<>'],
    ['empty verbatim tag on key', '!<> schemaVersion: 1\n', 1, '!<>'],
    ['empty verbatim tag on sequence item', 'items:\n  - !<> a\n', 2, '!<>'],
    ['empty verbatim tag on flow map', 'obj: !<> { a: 1 }\n', 1, '!<>'],
    ['empty verbatim tag on flow seq', 'seq: !<> [1, 2]\n', 1, '!<>'],
    ['empty verbatim tag on flow key', 'flow: { !<> a: 1 }\n', 1, '!<>'],
    ['empty verbatim tag on block scalar', 'a: !<> |\n  hello\n', 1, '!<>'],
    ['empty verbatim tag on root collection', '# comment\n!<> { a: 1 }\n', 2, '!<>'],
    ['first explicit tag reported when multiple tags appear', 'a: !<> 1\nb: !!str 2\n', 1, '!!str'],
    ['empty verbatim tag before later custom tag reports line 1', 'a: !<> 1\nb: !custom value\n', 1, '!custom'],
  ])('rejects explicit or custom tag without echoing tag text (%s)', (_, yaml, expectedLine, forbiddenEcho) => {
    const result = parseYamlBytes(toBytes(yaml));
    expect(result).toEqual({
      ok: false,
      line: expectedLine,
      message: '明示的なタグは許可されていません',
    });
    if (!result.ok) expect(result.message).not.toContain(forbiddenEcho);
  });

  test('reports syntax error before later explicit tag and never echoes raw YAML input in syntax/alias errors', () => {
    const duplicateBeforeTag = parseYamlBytes(toBytes('a: 1\na: 2\nb: !<> 3\n'));
    expect(duplicateBeforeTag).toEqual({
      ok: false,
      line: 2,
      message: 'マッピングのキーが重複しています',
    });

    const extraHeader = parseYamlBytes(toBytes('schemaVersion: 1\nquestion: |DEMO_SECRET_INPUT\n'));
    expect(extraHeader.ok).toBe(false);
    if (!extraHeader.ok) {
      expect(extraHeader.line).toBe(2);
      expect(extraHeader.message).toMatch(/^YAML 構文エラー（[A-Z0-9_]+）$/);
      expect(extraHeader.message).not.toContain('DEMO_SECRET_INPUT');
    }

    const undefAlias = parseYamlBytes(toBytes('a: *SECRET_ALIAS\n'));
    expect(undefAlias).toEqual({
      ok: false,
      line: 1,
      message: '未定義のエイリアスは参照できません',
    });

    const aliasBeforeSetTag = parseYamlBytes(toBytes('a: *missing\nb: !!set\n  x: 1\n'));
    expect(aliasBeforeSetTag).toEqual({
      ok: false,
      line: 1,
      message: '未定義のエイリアスは参照できません',
    });

    const cycleAlias = parseYamlBytes(toBytes('a: &SECRET_CYCLE [*SECRET_CYCLE]\n'));
    expect(cycleAlias).toEqual({
      ok: false,
      line: 1,
      message: '循環エイリアスは許可されていません',
    });
  });

  test.each([
    ['sequence key', '[a, b]: 1\n', 1],
    ['mapping key', '{ a: 1 }: 2\n', 1],
    ['alias-to-collection key', 'a: &k [1, 2]\n? *k\n: 3\n', 2],
    ['empty block key', ': value\n', 1],
    ['explicit empty key', '?\n: value\n', 1],
    ['empty flow key', '{ : value }\n', 1],
    ['plain null key', 'null: value\n', 1],
    ['plain Null key', 'Null: value\n', 1],
    ['plain NULL key', 'NULL: value\n', 1],
    ['plain tilde key', '~: value\n', 1],
  ])('rejects non-scalar or empty/null mapping key (%s)', (_, yaml, expectedLine) => {
    const result = parseYamlBytes(toBytes(yaml));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.line).toBe(expectedLine);
      expect(result.message.length).toBeGreaterThan(0);
    }
  });

  test.each([
    ['unresolved alias', 'a: 1\nb: *missing\n', 2, '未定義'],
    ['nested alias before null sibling key', 'a:\n  - *missing\nnull: 1\n', 2, '未定義'],
    ['forward alias', 'a: *later\nb: &later 1\n', 1, '未定義'],
    ['direct circular sequence alias', '&a [*a]\n', 1, '循環'],
    ['direct circular map alias', '&a { self: *a }\n', 1, '循環'],
    ['indirect circular alias', 'root: &a\n  nested:\n    back: *a\n', 3, '循環'],
  ])('rejects invalid alias (%s)', (_, yaml, expectedLine, expectedSubstring) => {
    const result = parseYamlBytes(toBytes(yaml));
    expect(result).toEqual({
      ok: false,
      line: expectedLine,
      message: expect.stringContaining(expectedSubstring),
    });
  });

  test('rejects 101 alias expansions (1 over limit) cleanly', () => {
    const refs = Array.from({ length: 101 }, () => '*a').join(', ');
    const yaml = `seed: &a 7\nitems: [${refs}]\n`;

    const result = parseYamlBytes(toBytes(yaml));
    expect(result).toEqual({
      ok: false,
      line: 2,
      message: expect.stringContaining('上限'),
    });
  });

  test('rejects billion-laughs exponential alias expansion without hanging', () => {
    const yaml = [
      'a: &a [lol, lol, lol, lol, lol, lol, lol, lol, lol]',
      'b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a]',
      'c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b]',
      'd: &d [*c, *c, *c, *c, *c, *c, *c, *c, *c]',
      'e: &e [*d, *d, *d, *d, *d, *d, *d, *d, *d]',
      '',
    ].join('\n');

    const result = parseYamlBytes(toBytes(yaml));
    expect(result).toEqual({
      ok: false,
      line: 4,
      message: expect.stringContaining('上限'),
    });
  });

  test('reports outermost alias line when nested alias chain exceeds expansion limit', () => {
    const yaml = [
      'a: &a 1',
      'b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]',
      'c: &c [*b, *b, *b, *b, *b, *b, *b, *b]',
      'd: *c',
      '',
    ].join('\n');

    const result = parseYamlBytes(toBytes(yaml));
    expect(result).toEqual({
      ok: false,
      line: 4,
      message: expect.stringContaining('上限'),
    });
  });
});

describe('parseFrontmatterBytes', () => {
  test('parses valid Markdown frontmatter and shifts every pointer line number by +1', () => {
    const md = [
      '---',
      'schemaVersion: 1',
      'id: SES-billing-01',
      'feature: FEAT-billing-coupon',
      'requirements:',
      '  - SPEC-bill-01',
      'risks: [RISK-SPEC-bill-01]',
      'note: |',
      '  indented',
      '  ---',
      '  still block scalar',
      '---',
      '# Exploratory Charter',
      '',
      'Body text',
      '---',
      'Horizontal rule in body is ignored',
      '',
    ].join('\n');

    const result = parseFrontmatterBytes(toBytes(md));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.document.value).toEqual({
      schemaVersion: 1,
      id: 'SES-billing-01',
      feature: 'FEAT-billing-coupon',
      requirements: ['SPEC-bill-01'],
      risks: ['RISK-SPEC-bill-01'],
      note: 'indented\n---\nstill block scalar\n',
    });
    expect(linesRecord(result.document)).toEqual({
      '': 2,
      '/schemaVersion': 2,
      '/id': 3,
      '/feature': 4,
      '/requirements': 5,
      '/requirements/0': 6,
      '/risks': 7,
      '/risks/0': 7,
      '/note': 8,
    });
  });

  test('supports CRLF line endings, UTF-8 BOM, and closing --- at EOF without trailing newline', () => {
    const md = ['---', 'schemaVersion: 1', 'id: SES-02', '---'].join('\r\n');
    const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
    const payload = toBytes(md);
    const withBom = new Uint8Array(bom.length + payload.length);
    withBom.set(bom, 0);
    withBom.set(payload, bom.length);

    const result = parseFrontmatterBytes(withBom);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.document.value).toEqual({
      schemaVersion: 1,
      id: 'SES-02',
    });
    expect(linesRecord(result.document)).toEqual({
      '': 2,
      '/schemaVersion': 2,
      '/id': 3,
    });
  });

  test('does not treat a line starting with --- followed by text as immediate frontmatter close', () => {
    const md = ['---', '---not-close: 1', 'a: 2', '---', 'Body', ''].join('\n');

    const result = parseFrontmatterBytes(toBytes(md));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.document.value).toEqual({
      '---not-close': 1,
      a: 2,
    });
    expect(linesRecord(result.document)).toEqual({
      '': 2,
      '/---not-close': 2,
      '/a': 3,
    });
  });

  test('rejects invalid UTF-8 bytes with line: null', () => {
    const result = parseFrontmatterBytes(new Uint8Array([0x2d, 0x2d, 0x2d, 0x0a, 0xff]));
    expect(result).toEqual({
      ok: false,
      line: null,
      message: expect.stringContaining('UTF-8'),
    });
  });

  test.each([
    ['no opening delimiter', '# Heading\n\nBody\n'],
    ['leading blank line before ---', '\n---\na: 1\n---\n'],
    ['trailing space after opening ---', '--- \na: 1\n---\n'],
    ['opening --- without newline', '---'],
    ['missing closing delimiter', '---\na: 1\nb: 2\n'],
    ['second line starts with --- followed by text without closing delimiter', '---\n---not-close\na: 1\n'],
    ['closing --- with trailing text', '---\na: 1\n---extra\n'],
    ['closing --- with trailing space', '---\na: 1\n--- \n'],
  ])('rejects malformed frontmatter delimiters (%s) with line: 1', (_, md) => {
    const result = parseFrontmatterBytes(toBytes(md));
    expect(result).toEqual({
      ok: false,
      line: 1,
      message: expect.stringContaining('frontmatter'),
    });
  });

  test.each([
    ['immediate closing LF', '---\n---\n'],
    ['immediate closing CRLF at EOF', '---\r\n---'],
    ['blank line only', '---\n\n---\n'],
    ['comment only', '---\n# empty\n---\n'],
  ])('rejects empty frontmatter (%s) with line: 2', (_, md) => {
    const result = parseFrontmatterBytes(toBytes(md));
    expect(result).toEqual({
      ok: false,
      line: 2,
      message: expect.stringContaining('空'),
    });
  });

  test.each([
    ['syntax error', '---\na: 1\nb: [1, 2\n---\n', 3],
    ['duplicate key', '---\nschemaVersion: 1\nid: SES-01\nid: SES-02\n---\n', 4],
    ['custom tag', '---\na: 1\nb: !custom foo\n---\n', 3],
    ['multiple documents via ...', '---\na: 1\n...\nb: 2\n---\n', 4],
    ['%YAML directive', '---\n%YAML 1.1\n---\na: 1\n---\n', 2],
    ['trailing %YAML directive after ...', '---\na: 1\n...\n%YAML 1.2\n---\n', 4],
    ['raw NUL control character', '---\na: 1\nb: "hi\u0000there"\n---\n', 3],
    ['circular alias', '---\nroot: &a\n  self: *a\n---\n', 3],
  ])('shifts YAML error line number by +1 inside frontmatter (%s)', (_, md, expectedLine) => {
    const result = parseFrontmatterBytes(toBytes(md));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.line).toBe(expectedLine);
      expect(result.message.length).toBeGreaterThan(0);
    }
  });

  test('normalizes standalone CR and mixed line breaks inside frontmatter and YAML', () => {
    const crYaml =
      'tailoring: light-brief\rrequirements:\r  - {id: REQ-A, summary: a, risk: {impact: 1, probability: 1}} # note\r  - {id: REQ-B, summary: b, risk: {impact: 5, probability: 2}}\r';
    const parsedYaml = parseYamlBytes(toBytes(crYaml));
    expect(parsedYaml.ok).toBe(true);
    if (!parsedYaml.ok) return;
    expect(parsedYaml.document.value).toEqual({
      tailoring: 'light-brief',
      requirements: [
        { id: 'REQ-A', summary: 'a', risk: { impact: 1, probability: 1 } },
        { id: 'REQ-B', summary: 'b', risk: { impact: 5, probability: 2 } },
      ],
    });
    expect(parsedYaml.document.lines.get('/requirements/0')).toBe(3);
    expect(parsedYaml.document.lines.get('/requirements/1')).toBe(4);

    const crFrontmatter = '---\rschemaVersion: 1\rid: SES-cr\r---\rBody with \u0000 ignored\r';
    const parsedFm = parseFrontmatterBytes(toBytes(crFrontmatter));
    expect(parsedFm.ok).toBe(true);
    if (!parsedFm.ok) return;
    expect(parsedFm.document.value).toEqual({ schemaVersion: 1, id: 'SES-cr' });
    expect(linesRecord(parsedFm.document)).toEqual({
      '': 2,
      '/schemaVersion': 2,
      '/id': 3,
    });
  });

  test.each([
    ['trailing %YAML after ...', 'a: 1\n...\n%YAML 1.2\n', 3, '%YAML ディレクティブは許可されていません'],
    ['trailing %YAML 1.1 after ...', 'a: 1\n...\n%YAML 1.1\n', 3, '%YAML ディレクティブは許可されていません'],
    ['trailing %TAG after ... and comment', 'a: 1\n...\n# comment\n%TAG !! tag:yaml.org,2002:\n', 4, '%TAG ディレクティブは許可されていません'],
    ['trailing unknown directive after ...', 'a: 1\n...\n%RESERVED foo\n', 3, 'YAML ディレクティブは許可されていません'],
  ])('rejects directives appearing after document end (%s)', (_, yaml, expectedLine, expectedMessage) => {
    const result = parseYamlBytes(toBytes(yaml));
    expect(result).toEqual({
      ok: false,
      line: expectedLine,
      message: expectedMessage,
    });
  });

  test.each([
    ['raw NUL in double quotes on line 1', 'title: "a\u0000b"\n', 1],
    ['raw BEL in double quotes on line 2', 'a: 1\nb: "a\u0007b"\n', 2],
    ['raw BS in single quotes', "a: 'x\u0008y'\n", 1],
    ['raw VT in double quotes', 'a: "x\u000by"\n', 1],
    ['raw FF in double quotes', 'a: "x\u000cy"\n', 1],
    ['raw ESC in double quotes', 'a: "x\u001by"\n', 1],
    ['raw US in double quotes', 'a: "x\u001fy"\n', 1],
    ['raw DEL in plain scalar', 'a: x\u007fy\n', 1],
    ['raw C1 0x80 in plain scalar', 'a: x\u0080y\n', 1],
    ['raw C1 0x81 in block scalar', 'a: |\n  x\u0081y\n', 2],
    ['raw C1 0x84 in plain scalar', 'a: x\u0084y\n', 1],
    ['raw C1 0x86 in plain scalar', 'a: x\u0086y\n', 1],
    ['raw C1 CSI 0x9B in comment', 'a: 1 # x\u009by\n', 1],
    ['raw C1 0x9F in plain scalar', 'a: x\u009fy\n', 1],
    ['raw BOM in plain scalar', 'title: a\uFEFFb\n', 1],
    ['raw BOM in block scalar on line 3', 'title: |\n  ok\n  a\uFEFFb\n', 3],
    ['raw BOM in block scalar header comment', 'title: | # hdr\uFEFF\n  ok\n', 1],
    ['raw BOM after quoted scalar in comment', 'title: "ok" # c\uFEFF\n', 1],
    ['raw BOM after flow collection in comment', 'items: [1] # c\uFEFF\n', 1],
    ['raw BOM in trailing document comment', 'a: 1\n# c\uFEFF\n', 2],
    ['second BOM after stream-start BOM', '\uFEFF\uFEFFa: 1\n', 1],
    ['raw non-character U+FFFE in plain scalar', 'a: x\ufffey\n', 1],
    ['raw non-character U+FFFF in block scalar', 'a: |\n  x\uffffy\n', 2],
  ])('rejects disallowed raw YAML 1.2.2 characters outside allowed positions (%s)', (_, yaml, expectedLine) => {
    const result = parseYamlBytes(toBytes(yaml));
    expect(result).toEqual({
      ok: false,
      line: expectedLine,
      message: expect.stringContaining('制御文字'),
    });
  });

  test('allows YAML 1.2.2 §5.1 nb-json characters inside quoted scalars and stream-start BOM', () => {
    const yaml = [
      '\uFEFFdqDel: "a\u007fb"',
      'dqC1: "a\u0081b"',
      'dqBom: "a\uFEFFb"',
      'dqNonChar: "a\ufffeb"',
      "sqDel: 'a\u007fb'",
      "sqC1: 'a\u0081b'",
      "sqBom: 'a\uFEFFb'",
      '',
    ].join('\n');
    const result = parseYamlBytes(toBytes(yaml));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.document.value).toEqual({
      dqDel: 'a\u007fb',
      dqC1: 'a\u0081b',
      dqBom: 'a\uFEFFb',
      dqNonChar: 'a\ufffeb',
      sqDel: 'a\u007fb',
      sqC1: 'a\u0081b',
      sqBom: 'a\uFEFFb',
    });
  });

  test('handles explicit empty key in block map during CST scanning', () => {
    const result = parseYamlBytes(toBytes('?\n: 1\n'));
    expect(result.ok).toBe(false);
  });

  test('allows empty quoted root scalar as empty string rather than empty document', () => {
    const result = parseYamlBytes(toBytes('""\n'));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.document.value).toBe('');
  });

  test('allows YAML 1.2.2 printable characters, escaped controls, and block scalars with %YAML', () => {
    const yaml = [
      'escaped: "a\\0b\\x1bc"',
      'tab: "a\tb"',
      'nel: "a\u0085b"',
      'nbsp: "a\u00a0b"',
      'block: |',
      '  %YAML 1.2',
      '  %TAG !! tag:yaml.org,2002:',
      '  !<> not-a-tag',
      'quotedTag: "!<> not-a-tag"',
      '...',
      '# trailing comment only',
      '',
    ].join('\n');
    const result = parseYamlBytes(toBytes(yaml));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.document.value).toEqual({
      escaped: 'a\u0000b\u001bc',
      tab: 'a\tb',
      nel: 'a\u0085b',
      nbsp: 'a\u00a0b',
      block: '%YAML 1.2\n%TAG !! tag:yaml.org,2002:\n!<> not-a-tag\n',
      quotedTag: '!<> not-a-tag',
    });
  });

  test('applies integer constraints at the alias path independently of the anchor', () => {
    const yaml = 'base: &base [{count: 5.0000000000000001}]\ncopy: *base\n';
    const result = parseYamlBytes(toBytes(yaml), {
      strictInteger: (pointer) => pointer === '/copy/0/count',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.document.value).toEqual({
      base: [{ count: 5 }],
      copy: [{ count: Number.NaN }],
    });
  });

  test('invalidates inexact numeric scalars when strictInteger matches, including through aliases', () => {
    const yaml = [
      'anchor: &num 5.0000000000000001',
      'alias: *num',
      'exact: 1.0',
      'freeReal: 1.00000000000000001',
      'str: "hello"',
      '',
    ].join('\n');
    const result = parseYamlBytes(toBytes(yaml), {
      strictInteger: (pointer) => pointer !== '/freeReal',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const value = result.document.value as Record<string, unknown>;
    expect(Number.isNaN(value.anchor)).toBe(true);
    expect(Number.isNaN(value.alias)).toBe(true);
    expect(value.exact).toBe(1);
    expect(value.freeReal).toBe(1);
    expect(value.str).toBe('hello');
  });

  test.each([
    ['plain zero', '0', true],
    ['negative zero', '-0', true],
    ['zero decimal', '0.0', true],
    ['negative zero decimal', '-0.0', true],
    ['zero with negative exp', '0.0e-9999', true],
    ['plain int', '5', true],
    ['int containing internal zero', '101', true],
    ['two-digit int above 90 prefix', '99', true],
    ['plus int', '+5', true],
    ['negative int', '-5', true],
    ['exact decimal integer', '1.0', true],
    ['trailing dot integer', '1.', true],
    ['exact decimal with trailing zeros', '10.00', true],
    ['scientific integer 1e0', '1e0', true],
    ['scientific integer 10e-1', '10e-1', true],
    ['scientific integer 0.5e1', '0.5e1', true],
    ['scientific integer leading dot .5e+1', '.5e+1', true],
    ['scientific multi-digit leading dot .25e2', '.25e2', true],
    ['scientific 16-digit safe 9e15', '9e15', true],
    ['MAX_SAFE_INTEGER', '9007199254740991', true],
    ['negative MAX_SAFE_INTEGER', '-9007199254740991', true],
    ['MAX_SAFE_INTEGER decimal', '9007199254740991.0', true],
    ['MAX_SAFE_INTEGER scaled', '90071992547409910e-1', true],
    ['octal int', '0o7', true],
    ['multi-digit octal int', '0o77', true],
    ['hex int', '0x5', true],
    ['hex MAX_SAFE_INTEGER', '0x1fffffffffffff', true],
    ['1.00000000000000001 rounds to 1', '1.00000000000000001', false],
    ['long zero run before trailing non-zero digit stays linear', `1.${'0'.repeat(20_000)}1`, false],
    ['5.0000000000000001 rounds to 5', '5.0000000000000001', false],
    ['0.9999999999999999999 rounds to 1', '0.9999999999999999999', false],
    ['-1e-9999 underflows to -0', '-1e-9999', false],
    ['1e-9999 underflows to 0', '1e-9999', false],
    ['1.5 non-integer', '1.5', false],
    ['MAX_SAFE_INTEGER + 1', '9007199254740992', false],
    ['negative MAX_SAFE_INTEGER - 1', '-9007199254740992', false],
    ['16-digit unsafe 91e14', '91e14', false],
    ['17-digit 1e16', '1e16', false],
    ['huge exponent 1e9999999999', '1e9999999999', false],
    ['hex unsafe 2^53', '0x20000000000000', false],
    ['octal unsafe', '0o400000000000000000', false],
    ['leading space before hex', ' 0x5', false],
    ['trailing space after hex', '0x5 ', false],
    ['leading garbage before hex', 'x0x5', false],
    ['trailing garbage after hex', '0x5g', false],
    ['leading garbage before decimal', 'a1', false],
    ['trailing garbage after decimal', '1x', false],
    ['positive inf', '.inf', false],
    ['negative inf', '-.inf', false],
    ['nan', '.nan', false],
  ])('isExactSafeIntegerSource(%s: %s) === %s', (_, source, expected) => {
    expect(isExactSafeIntegerSource(source)).toBe(expected);
  });
});
