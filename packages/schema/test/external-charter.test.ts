import { describe, expect, test } from 'vitest';
import {
  parseExternalCharter,
  SCHEMA_VERSION,
  type ExternalCharterFrontmatter,
} from '../src/index.ts';

function validCharter(): ExternalCharterFrontmatter {
  return {
    schemaVersion: SCHEMA_VERSION,
    id: 'SES-billing-01',
    feature: 'FEAT-billing-coupon',
    requirements: ['SPEC-bill-01', 'REQ-bill-02'],
    risks: ['RISK-SPEC-bill-01', 'RISK-REQ-bill-02'],
  };
}

describe('parseExternalCharter', () => {
  test('accepts valid frontmatter', () => {
    const input = validCharter();
    expect(parseExternalCharter(input)).toEqual({ ok: true, value: input });
  });

  test.each([
    ['null', null],
    ['undefined', undefined],
    ['array', []],
    ['string', 'SES-01'],
    ['number', 42],
  ])('rejects non-record input: %s', (_, raw) => {
    expect(parseExternalCharter(raw)).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '',
          message: 'オブジェクトである必要があります',
        },
      ],
    });
  });

  test('rejects unsupported schemaVersion', () => {
    expect(parseExternalCharter({ ...validCharter(), schemaVersion: 2 })).toEqual({
      ok: false,
      problems: [
        {
          code: 'unsupported_schema_version',
          pointer: '/schemaVersion',
          message: 'schemaVersion は 1 である必要があります',
        },
      ],
    });
  });

  test.each([
    ['wrong id prefix', { id: 'MODEL-01' }, 'invalid_value', '/id'],
    ['empty id body', { id: 'SES-' }, 'invalid_value', '/id'],
    ['non-string id', { id: 10 }, 'invalid_value', '/id'],
    ['missing feature', { feature: undefined }, 'traceability_bypass', '/feature'],
    ['empty feature', { feature: '' }, 'traceability_bypass', '/feature'],
    ['wrong-kind feature', { feature: 'SPEC-bill-01' }, 'traceability_bypass', '/feature'],
    ['non-string feature number', { feature: 123 }, 'invalid_value', '/feature'],
    ['non-string feature null', { feature: null }, 'invalid_value', '/feature'],
    ['missing requirements', { requirements: undefined }, 'traceability_bypass', '/requirements'],
    ['empty requirements', { requirements: [] }, 'traceability_bypass', '/requirements'],
    ['non-array requirements', { requirements: 'SPEC-bill-01' }, 'invalid_value', '/requirements'],
    ['non-string requirement element', { requirements: [42] }, 'invalid_value', '/requirements/0'],
    ['empty string requirement element', { requirements: [''] }, 'invalid_value', '/requirements/0'],
    ['wrong-kind requirement element', { requirements: ['FEAT-01'] }, 'traceability_bypass', '/requirements/0'],
    ['missing risks', { risks: undefined }, 'traceability_bypass', '/risks'],
    ['empty risks', { risks: [] }, 'traceability_bypass', '/risks'],
    ['non-array risks', { risks: 'RISK-SPEC-bill-01' }, 'invalid_value', '/risks'],
    ['non-string risk element', { risks: [null] }, 'invalid_value', '/risks/0'],
    ['empty string risk element', { risks: [''] }, 'invalid_value', '/risks/0'],
    ['wrong-kind risk element', { risks: ['SPEC-bill-01'] }, 'traceability_bypass', '/risks/0'],
  ])(
    'enforces reference priority and id checks: %s',
    (_, override, expectedCode, expectedPointer) => {
      const input: Record<string, unknown> = { ...validCharter(), ...override };
      for (const [key, value] of Object.entries(override)) {
        if (value === undefined) delete input[key];
      }

      const parsed = parseExternalCharter(input);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
          { code: expectedCode, pointer: expectedPointer },
        ]);
      }
    },
  );

  test('reports unknown keys', () => {
    const parsed = parseExternalCharter({
      ...validCharter(),
      timeboxMinutes: 45,
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'unknown_key', pointer: '/timeboxMinutes' },
      ]);
    }
  });

  test('rejects Array subclasses and ignores overridden entries/iterator/getters on reference arrays', () => {
    class RefList extends Array<unknown> {
      override *entries(): ArrayIterator<[number, unknown]> {}
      override *[Symbol.iterator](): ArrayIterator<unknown> {
        yield 999;
      }
    }

    expect(
      parseExternalCharter({
        ...validCharter(),
        requirements: new RefList('BAD-ID'),
        risks: new RefList(),
      }),
    ).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/requirements',
          message: '配列である必要があります',
        },
        {
          code: 'invalid_value',
          pointer: '/risks',
          message: '配列である必要があります',
        },
      ],
    });

    const badPlain = ['BAD-ID'];
    Object.defineProperty(badPlain, 'entries', { value: function* () {} });
    expect(parseExternalCharter({ ...validCharter(), requirements: badPlain })).toEqual({
      ok: false,
      problems: [
        {
          code: 'traceability_bypass',
          pointer: '/requirements/0',
          message: 'REQ- または SPEC- で始まる識別子が必要です',
        },
      ],
    });

    const trickedIterator = ['SPEC-bill-01'];
    Object.defineProperty(trickedIterator, Symbol.iterator, {
      value: function* () {
        yield 999;
      },
    });
    const getterReqs: unknown[] = new Array(1);
    let reads = 0;
    Object.defineProperty(getterReqs, 0, {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? 'SPEC-bill-01' : 999;
      },
    });
    expect(parseExternalCharter({ ...validCharter(), requirements: trickedIterator })).toEqual({
      ok: true,
      value: {
        ...validCharter(),
        requirements: ['SPEC-bill-01'],
      },
    });
    expect(parseExternalCharter({ ...validCharter(), requirements: getterReqs })).toEqual({
      ok: true,
      value: {
        ...validCharter(),
        requirements: ['SPEC-bill-01'],
      },
    });
  });
});
