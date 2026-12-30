import { describe, expect, test } from 'vitest';
import {
  INCOMPLETENESS_SCOPES,
  INCOMPLETENESS_STATUSES,
  parseIncompleteness,
  SCHEMA_VERSION,
  type IncompletenessRecord,
} from '../src/index.ts';

function validBase(): IncompletenessRecord {
  return {
    schemaVersion: SCHEMA_VERSION,
    id: 'INC-72b0e4',
    feature: 'FEAT-billing-coupon',
    scope: 'design',
    description: '複数クーポン併用時の端数丸め1円差を現行リリースでは受け入れる',
    safetyNet: '差額が生じた注文は問い合わせ時に1円単位で返金する',
    revisitAt: '2027-03-31',
    status: 'approved',
  };
}

describe('parseIncompleteness', () => {
  test('exports incompleteness enumerations', () => {
    expect(INCOMPLETENESS_SCOPES).toEqual(['plan', 'design']);
    expect(INCOMPLETENESS_STATUSES).toEqual(['proposed', 'approved', 'closed']);
  });

  test('verifies all 8 combinations of scope (2) x target (none, req, def, both)', () => {
    const targets = [
      { label: 'none', fields: {} },
      { label: 'requirements', fields: { requirements: ['SPEC-bill-01'] } },
      { label: 'defeaters', fields: { defeaters: ['DEF-bill-02'] } },
      {
        label: 'both',
        fields: { requirements: ['SPEC-bill-01'], defeaters: ['DEF-bill-02'] },
      },
    ] as const;

    let total = 0;
    let accepted = 0;
    let rejected = 0;

    for (const scope of INCOMPLETENESS_SCOPES) {
      for (const target of targets) {
        total += 1;
        const input = {
          ...validBase(),
          scope,
          ...target.fields,
        };
        const parsed = parseIncompleteness(input);
        const shouldAccept =
          (scope === 'plan' && (target.label === 'none' || target.label === 'requirements')) ||
          (scope === 'design' && target.label !== 'both');

        if (shouldAccept) {
          accepted += 1;
          expect(parsed).toEqual({ ok: true, value: input });
        } else {
          rejected += 1;
          expect(parsed).toEqual({
            ok: false,
            problems: [
              {
                code: 'invalid_value',
                pointer: '/defeaters',
                message:
                  scope === 'plan'
                    ? 'scope が plan の場合、defeaters は指定できません'
                    : 'requirements と defeaters はどちらか一方だけ指定できます',
              },
            ],
          });
        }
      }
    }

    expect(total).toBe(8);
    expect(accepted).toBe(5);
    expect(rejected).toBe(3);
  });

  test('treats empty target arrays as omitted in design scope, but rejects defeaters key in plan scope', () => {
    const designWithEmptyDefeaters = parseIncompleteness({
      ...validBase(),
      scope: 'design',
      requirements: ['SPEC-bill-01'],
      defeaters: [],
    });
    expect(designWithEmptyDefeaters).toEqual({
      ok: true,
      value: {
        ...validBase(),
        scope: 'design',
        requirements: ['SPEC-bill-01'],
      },
    });
    if (designWithEmptyDefeaters.ok) {
      expect(Object.hasOwn(designWithEmptyDefeaters.value, 'defeaters')).toBe(false);
    }

    const designWithEmptyRequirements = parseIncompleteness({
      ...validBase(),
      scope: 'design',
      requirements: [],
      defeaters: ['DEF-bill-02'],
    });
    expect(designWithEmptyRequirements).toEqual({
      ok: true,
      value: {
        ...validBase(),
        scope: 'design',
        defeaters: ['DEF-bill-02'],
      },
    });
    if (designWithEmptyRequirements.ok) {
      expect(Object.hasOwn(designWithEmptyRequirements.value, 'requirements')).toBe(false);
    }

    const planWithEmptyRequirements = parseIncompleteness({
      ...validBase(),
      scope: 'plan',
      requirements: [],
    });
    expect(planWithEmptyRequirements).toEqual({
      ok: true,
      value: {
        ...validBase(),
        scope: 'plan',
      },
    });

    const planWithEmptyDefeaters = parseIncompleteness({
      ...validBase(),
      scope: 'plan',
      defeaters: [],
    });
    expect(planWithEmptyDefeaters.ok).toBe(false);
    if (!planWithEmptyDefeaters.ok) {
      expect(planWithEmptyDefeaters.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/defeaters' },
      ]);
    }
  });

  test('accepts all 3 statuses and rejects unknown status', () => {
    expect(INCOMPLETENESS_STATUSES.length).toBe(3);
    for (const status of INCOMPLETENESS_STATUSES) {
      expect(parseIncompleteness({ ...validBase(), status }).ok).toBe(true);
    }
    const invalid = parseIncompleteness({ ...validBase(), status: 'expired' });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/status' },
      ]);
    }
  });

  test('verifies all 4 safetyNet cases (valid, empty, whitespace including Unicode NEL/BOM, omitted)', () => {
    expect(parseIncompleteness(validBase()).ok).toBe(true);

    for (const bad of ['', '   \t\n ', '\u0085', '\uFEFF', undefined]) {
      const input: Record<string, unknown> = { ...validBase(), safetyNet: bad };
      if (bad === undefined) delete input.safetyNet;
      const parsed = parseIncompleteness(input);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
          { code: 'invalid_value', pointer: '/safetyNet' },
        ]);
      }
    }
  });

  test('verifies all 6 revisitAt cases (date, tz timestamp, no-tz timestamp, nonexistent date, empty, omitted)', () => {
    expect(parseIncompleteness({ ...validBase(), revisitAt: '2027-03-31' }).ok).toBe(true);
    expect(
      parseIncompleteness({ ...validBase(), revisitAt: '2027-03-31T09:00:00+09:00' }).ok,
    ).toBe(true);
    expect(
      parseIncompleteness({ ...validBase(), revisitAt: '2027-12-01T13:00+09:00' }).ok,
    ).toBe(true);
    expect(parseIncompleteness({ ...validBase(), revisitAt: '2028-02-29T00:00:00Z' }).ok).toBe(
      true,
    );

    for (const revisitAt of ['2027-03-31T09:00:00', '2027-02-29', '']) {
      expect(parseIncompleteness({ ...validBase(), revisitAt })).toEqual({
        ok: false,
        problems: [
          {
            code: 'invalid_value',
            pointer: '/revisitAt',
            message: 'YYYY-MM-DD またはタイムゾーン付き ISO 8601 日時が必要です',
          },
        ],
      });
    }
    const omittedRevisitAt: Record<string, unknown> = { ...validBase() };
    delete omittedRevisitAt.revisitAt;
    const parsedOmitted = parseIncompleteness(omittedRevisitAt);
    expect(parsedOmitted.ok).toBe(false);
    if (!parsedOmitted.ok) {
      expect(parsedOmitted.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/revisitAt' },
      ]);
    }
  });

  test.each([
    ['wrong id prefix', { id: 'Q-1' }, 'invalid_value', '/id'],
    ['missing feature', { feature: undefined }, 'traceability_bypass', '/feature'],
    ['empty feature', { feature: '' }, 'traceability_bypass', '/feature'],
    ['non-string feature', { feature: 12 }, 'invalid_value', '/feature'],
    ['wrong-kind feature', { feature: 'DEF-1' }, 'traceability_bypass', '/feature'],
    ['non-array requirements', { requirements: 'SPEC-1' }, 'invalid_value', '/requirements'],
    ['non-string requirement element', { requirements: [1] }, 'invalid_value', '/requirements/0'],
    ['empty requirement element', { requirements: [''] }, 'invalid_value', '/requirements/0'],
    ['wrong-kind requirement element', { requirements: ['DEF-1'] }, 'traceability_bypass', '/requirements/0'],
    ['non-array defeaters', { defeaters: 'DEF-1' }, 'invalid_value', '/defeaters'],
    ['non-string defeater element', { defeaters: [null] }, 'invalid_value', '/defeaters/0'],
    ['empty defeater element', { defeaters: [''] }, 'invalid_value', '/defeaters/0'],
    ['wrong-kind defeater element', { defeaters: ['SPEC-1'] }, 'traceability_bypass', '/defeaters/0'],
    ['blank description', { description: '   ' }, 'invalid_value', '/description'],
  ])('enforces reference priority and field checks: %s', (_, override, expectedCode, expectedPointer) => {
    const input: Record<string, unknown> = { ...validBase(), ...override };
    for (const [key, value] of Object.entries(override)) {
      if (value === undefined) delete input[key];
    }
    const parsed = parseIncompleteness(input);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: expectedCode, pointer: expectedPointer },
      ]);
    }
  });

  test('still checks target cross-field errors when unrelated fields fail', () => {
    const parsed = parseIncompleteness({
      ...validBase(),
      scope: 'plan',
      description: '',
      defeaters: ['DEF-bill-02'],
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/description' },
        { code: 'invalid_value', pointer: '/defeaters' },
      ]);
    }
  });

  test('still checks defeater refs without triggering design mutual-exclusion when scope is invalid', () => {
    const parsed = parseIncompleteness({
      ...validBase(),
      scope: 'release',
      defeaters: ['SPEC-1'],
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/scope' },
        { code: 'traceability_bypass', pointer: '/defeaters/0' },
      ]);
    }

    const emptyReqsWithDefeatersAndBadDescription = parseIncompleteness({
      ...validBase(),
      scope: 'design',
      description: '',
      requirements: [],
      defeaters: ['DEF-bill-02'],
    });
    expect(emptyReqsWithDefeatersAndBadDescription.ok).toBe(false);
    if (!emptyReqsWithDefeatersAndBadDescription.ok) {
      expect(
        emptyReqsWithDefeatersAndBadDescription.problems.map(({ code, pointer }) => ({
          code,
          pointer,
        })),
      ).toEqual([{ code: 'invalid_value', pointer: '/description' }]);
    }

    const bothWithBadScope = parseIncompleteness({
      ...validBase(),
      scope: 'release',
      requirements: ['SPEC-bill-01'],
      defeaters: ['DEF-bill-02'],
    });
    expect(bothWithBadScope.ok).toBe(false);
    if (!bothWithBadScope.ok) {
      expect(bothWithBadScope.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/scope' },
      ]);
    }
  });

  test('rejects unknown keys and unsupported schemaVersion', () => {
    const unknownKey = parseIncompleteness({ ...validBase(), owner: 'rym' });
    expect(unknownKey.ok).toBe(false);
    if (!unknownKey.ok) {
      expect(unknownKey.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'unknown_key', pointer: '/owner' },
      ]);
    }

    expect(parseIncompleteness({ ...validBase(), schemaVersion: 99 })).toEqual({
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

  test('rejects Array subclasses and ignores overridden iterator/getter on optional ref arrays', () => {
    class EmptySubclass extends Array<unknown> {}
    class FilledSubclass extends Array<unknown> {
      override *entries(): ArrayIterator<[number, unknown]> {}
      override *[Symbol.iterator](): ArrayIterator<unknown> {
        yield 999;
      }
    }

    expect(
      parseIncompleteness({
        ...validBase(),
        requirements: new EmptySubclass(),
        defeaters: new FilledSubclass('BAD'),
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
          pointer: '/defeaters',
          message: '配列である必要があります',
        },
      ],
    });

    const trickedDefeaters = ['DEF-bill-02'];
    Object.defineProperty(trickedDefeaters, Symbol.iterator, {
      value: function* () {
        yield 999;
      },
    });
    const parsedTricked = parseIncompleteness({
      ...validBase(),
      defeaters: trickedDefeaters,
    });
    expect(parsedTricked).toEqual({
      ok: true,
      value: {
        ...validBase(),
        defeaters: ['DEF-bill-02'],
      },
    });

    const getterDefeaters: unknown[] = new Array(1);
    let reads = 0;
    Object.defineProperty(getterDefeaters, 0, {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? 'DEF-bill-02' : 999;
      },
    });
    const parsedGetter = parseIncompleteness({
      ...validBase(),
      defeaters: getterDefeaters,
    });
    expect(parsedGetter).toEqual({
      ok: true,
      value: {
        ...validBase(),
        defeaters: ['DEF-bill-02'],
      },
    });

    const badPlain = ['SPEC-wrong'];
    Object.defineProperty(badPlain, 'entries', { value: function* () {} });
    expect(parseIncompleteness({ ...validBase(), defeaters: badPlain })).toEqual({
      ok: false,
      problems: [
        {
          code: 'traceability_bypass',
          pointer: '/defeaters/0',
          message: 'DEF- で始まる識別子が必要です',
        },
      ],
    });
  });
});
