import { describe, expect, test } from 'vitest';
import {
  parseQuestion,
  QUESTION_SCOPES,
  QUESTION_SOURCES,
  QUESTION_STATUSES,
  SCHEMA_VERSION,
  type AnsweredQuestionRecord,
  type AnswerHistoryEntry,
  type OpenQuestionRecord,
} from '../src/index.ts';

function validOpenQuestion(): OpenQuestionRecord {
  return {
    schemaVersion: SCHEMA_VERSION,
    id: 'Q-a8f3c1',
    feature: 'FEAT-billing-coupon',
    requirements: ['SPEC-bill-01'],
    scope: 'design',
    source: 'formal_counterexample',
    question: '送料の判定は割引前か割引後か',
    options: ['割引前', '割引後'],
    counterexample: '{"subtotal": 5000, "discountRate": 5}\n',
    status: 'open',
  };
}

function validAnsweredQuestion(): AnsweredQuestionRecord {
  return {
    ...validOpenQuestion(),
    status: 'answered',
    answer: '割引前',
    rationale: '値引きで負担が増えると問い合わせになる',
    decidedBy: 'rym',
    answeredAt: '2027-01-15T09:00:00+09:00',
  };
}

const legacyEntry: AnswerHistoryEntry = {
  answer: '割引後',
  rationale: '支払額を基準とする',
  decidedBy: 'owner',
  answeredAt: '2027-01-14T09:00:00Z',
  answerHash: 'a'.repeat(64),
};

describe('parseQuestion', () => {
  test('exports question enumerations', () => {
    expect(QUESTION_SCOPES).toEqual(['plan', 'design']);
    expect(QUESTION_SOURCES).toEqual([
      'undefined_spec',
      'formal_counterexample',
      'neutral_observation',
    ]);
    expect(QUESTION_STATUSES).toEqual(['open', 'answered']);
  });

  test('accepts full open and answered question records preserving requirements, options, and counterexample', () => {
    const open = validOpenQuestion();
    expect(parseQuestion(open)).toEqual({ ok: true, value: open });

    const answered = validAnsweredQuestion();
    expect(parseQuestion(answered)).toEqual({ ok: true, value: answered });
  });

  test('keeps a legacy answer, an initial operation and a revision history distinct', () => {
    const old = validAnsweredQuestion();
    const current = { ...old, operationId: 'op-2' };
    const prior = { ...legacyEntry, operationId: 'op-1', answerHash: 'b'.repeat(64) };
    for (const input of [
      old,
      current,
      { ...current, history: [] },
      { ...current, history: [prior] },
      { ...current, history: [legacyEntry, prior] },
    ]) {
      expect(parseQuestion(input)).toStrictEqual({ ok: true, value: input });
    }
  });

  test('rejects operation and history on an open question', () => {
    expect(parseQuestion({ ...validOpenQuestion(), operationId: 'op-1', history: [legacyEntry] })).toMatchObject({
      ok: false,
      problems: [
        { code: 'invalid_value', pointer: '/operationId' },
        { code: 'invalid_value', pointer: '/history' },
      ],
    });
  });

  test('omits undefined answer fields on open questions but rejects explicit operation metadata', () => {
    const open = validOpenQuestion();
    expect(parseQuestion({
      ...open, answer: undefined, rationale: undefined, decidedBy: undefined, answeredAt: undefined,
    })).toStrictEqual({ ok: true, value: open });
    expect(parseQuestion({ ...open, operationId: undefined, history: undefined })).toMatchObject({
      ok: false,
      problems: [
        { code: 'invalid_value', pointer: '/operationId' },
        { code: 'invalid_value', pointer: '/history' },
      ],
    });
  });

  test('reports forbidden operation metadata once even when its contents are malformed', () => {
    for (const history of ['bad', [null], undefined]) {
      expect(parseQuestion({ ...validOpenQuestion(), operationId: 0, history })).toStrictEqual({
        ok: false,
        problems: [
          {
            code: 'invalid_value', pointer: '/operationId',
            message: 'status が open の場合、operationId は指定できません',
          },
          {
            code: 'invalid_value', pointer: '/history',
            message: 'status が open の場合、history は指定できません',
          },
        ],
      });
    }
  });

  test('keeps later history diagnostics even when earlier entries fail validation', () => {
    const parsed = parseQuestion({
      ...validAnsweredQuestion(),
      operationId: 'op-3',
      history: [
        { ...legacyEntry, answer: 1 },
        legacyEntry,
        null,
        { ...legacyEntry, operationId: undefined },
        { ...legacyEntry, operationId: 'op-2' },
        legacyEntry,
      ],
    });
    expect(parsed).toMatchObject({
      ok: false,
      problems: [
        { code: 'invalid_value', pointer: '/history/0/answer' },
        { code: 'invalid_value', pointer: '/history/2' },
        { code: 'invalid_value', pointer: '/history/3/operationId' },
        { code: 'invalid_value', pointer: '/history/1/operationId' },
        { code: 'invalid_value', pointer: '/history/5/operationId' },
      ],
    });
  });

  test('reports only one diagnostic for an explicitly invalid current operation', () => {
    expect(parseQuestion({
      ...validAnsweredQuestion(), history: [legacyEntry], operationId: undefined,
    })).toMatchObject({
      ok: false, problems: [{ code: 'invalid_value', pointer: '/operationId' }],
    });
  });

  test('checks operation IDs only on plain entries of a plain history array', () => {
    class History extends Array<AnswerHistoryEntry> {}
    const input = { ...validAnsweredQuestion(), operationId: 'op-1' };
    expect(parseQuestion({ ...input, history: new History(legacyEntry, legacyEntry) })).toStrictEqual({
      ok: false,
      problems: [{ code: 'invalid_value', pointer: '/history', message: '配列である必要があります' }],
    });
    expect(parseQuestion({ ...input, history: [legacyEntry, 42] })).toStrictEqual({
      ok: false,
      problems: [{
        code: 'invalid_value', pointer: '/history/1', message: 'オブジェクトである必要があります',
      }],
    });
  });

  test.each([
    [{ operationId: '' }, '/operationId'],
    [{ operationId: undefined }, '/operationId'],
    [{ history: [] }, '/operationId'],
    [{ history: [legacyEntry] }, '/operationId'],
    [{ history: 'bad' }, '/history'],
    [{ operationId: 'op-1', history: undefined }, '/history'],
    [{ operationId: 'op-1', history: {} }, '/history'],
    [{ operationId: 'op-2', history: [legacyEntry, legacyEntry] }, '/history/1/operationId'],
  ] as const)('rejects missing or malformed operation metadata %o', (fields, pointer) => {
    expect(parseQuestion({ ...validAnsweredQuestion(), ...fields })).toMatchObject({
      ok: false,
      problems: [{
        code: 'invalid_value', pointer,
        message: expect.stringMatching(pointer === '/history/1/operationId' ? /操作 ID.*先頭.*旧回答/ : /\S/),
      }],
    });
  });

  test.each([
    ['answer', ' ', 'invalid_value'],
    ['rationale', '', 'invalid_value'],
    ['decidedBy', 42, 'invalid_value'],
    ['answeredAt', '2027-01-01', 'invalid_value'],
    ['answerHash', 'A'.repeat(64), 'invalid_value'],
    ['answerHash', 'a'.repeat(63), 'invalid_value'],
    ['operationId', ' ', 'invalid_value'],
    ['operationId', undefined, 'invalid_value'],
    ['extra', 'explanation', 'unknown_key'],
  ] as const)('validates each history field %s with %o', (field, value, code) => {
    const input = {
      ...validAnsweredQuestion(),
      operationId: 'op-2',
      history: [{ ...legacyEntry, [field]: value }],
    };
    expect(parseQuestion(input)).toMatchObject({
      ok: false,
      problems: [{
        code, pointer: `/history/0/${field}`,
        message: expect.stringMatching(field === 'answerHash' ? /SHA-256.*小文字16進64桁/ : /\S/),
      }],
    });
  });

  test('verifies all 8 combinations of scope x status x answer presence (4 accepted, 4 rejected)', () => {
    const answerBlock = {
      answer: '割引前',
      rationale: '値引きで負担が増えると問い合わせになる',
      decidedBy: 'rym',
      answeredAt: '2027-01-15T09:00:00+09:00',
    };
    let total = 0;
    let accepted = 0;
    let rejected = 0;

    for (const scope of QUESTION_SCOPES) {
      for (const status of QUESTION_STATUSES) {
        for (const hasAnswer of [false, true]) {
          total += 1;
          const input: Record<string, unknown> = {
            schemaVersion: SCHEMA_VERSION,
            id: 'Q-combo-1',
            feature: 'FEAT-billing-coupon',
            scope,
            source: 'undefined_spec',
            question: '境界値の扱いはどうするか',
            status,
            ...(hasAnswer ? answerBlock : {}),
          };
          const parsed = parseQuestion(input);
          const shouldAccept =
            (status === 'open' && !hasAnswer) || (status === 'answered' && hasAnswer);

          if (shouldAccept) {
            accepted += 1;
            expect(parsed).toEqual({ ok: true, value: input });
          } else {
            rejected += 1;
            expect(parsed.ok).toBe(false);
            if (!parsed.ok) {
              expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
                { code: 'invalid_value', pointer: '/answer' },
                { code: 'invalid_value', pointer: '/rationale' },
                { code: 'invalid_value', pointer: '/decidedBy' },
                { code: 'invalid_value', pointer: '/answeredAt' },
              ]);
            }
          }
        }
      }
    }

    expect(total).toBe(8);
    expect(accepted).toBe(4);
    expect(rejected).toBe(4);
  });

  test.each(['answer', 'rationale', 'decidedBy', 'answeredAt'] as const)(
    'rejects open question with only %s present',
    (field) => {
      const answerValues: Record<typeof field, string> = {
        answer: '割引前',
        rationale: '理由',
        decidedBy: 'rym',
        answeredAt: '2027-01-15T09:00:00Z',
      };
      const parsed = parseQuestion({
        ...validOpenQuestion(),
        [field]: answerValues[field],
      });
      expect(parsed).toEqual({
        ok: false,
        problems: [
          {
            code: 'invalid_value',
            pointer: `/${field}`,
            message: `status が open の場合、${field} は指定できません`,
          },
        ],
      });
    },
  );

  test.each(['answer', 'rationale', 'decidedBy', 'answeredAt'] as const)(
    'rejects answered question missing only %s',
    (field) => {
      const input: Record<string, unknown> = { ...validAnsweredQuestion() };
      delete input[field];
      const parsed = parseQuestion(input);
      expect(parsed).toEqual({
        ok: false,
        problems: [
          {
            code: 'invalid_value',
            pointer: `/${field}`,
            message:
              field === 'answeredAt'
                ? 'status が answered の場合、answeredAt はタイムゾーン付き ISO 8601 日時が必要です'
                : `status が answered の場合、${field} は空白以外の文字列が必要です`,
          },
        ],
      });
    },
  );

  test('still reports answer cross-field errors when unrelated fields fail', () => {
    const parsed = parseQuestion({
      ...validOpenQuestion(),
      question: '',
      answer: '割引前',
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/question' },
        { code: 'invalid_value', pointer: '/answer' },
      ]);
    }
  });

  test('preserves exact counterexample strings and rejects non-string counterexample', () => {
    for (const rawCounterexample of ['1e-400', '00123', '', 'line1\nline2\n']) {
      const parsed = parseQuestion({
        ...validOpenQuestion(),
        counterexample: rawCounterexample,
      });
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.value.counterexample).toBe(rawCounterexample);
      }
    }

    for (const badCounterexample of [123, { subtotal: 5000 }, ['a'], true, null]) {
      const parsed = parseQuestion({
        ...validOpenQuestion(),
        counterexample: badCounterexample,
      });
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
          { code: 'invalid_value', pointer: '/counterexample' },
        ]);
      }
    }
  });

  test.each([
    ['date-only', '2027-01-15'],
    ['missing timezone', '2027-01-15T09:00:00'],
    ['nonexistent calendar date', '2027-02-29T09:00:00Z'],
    ['empty string', ''],
    ['number', 1736931600],
  ])('rejects invalid answeredAt: %s', (_, answeredAt) => {
    const parsed = parseQuestion({
      ...validAnsweredQuestion(),
      answeredAt,
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/answeredAt' },
      ]);
    }
  });

  test('treats empty requirements array identically to omitted', () => {
    const withoutReqs: Record<string, unknown> = { ...validOpenQuestion() };
    delete withoutReqs.requirements;
    const withEmptyReqs = { ...validOpenQuestion(), requirements: [] };

    const parsedWithout = parseQuestion(withoutReqs);
    const parsedEmpty = parseQuestion(withEmptyReqs);

    expect(parsedWithout.ok).toBe(true);
    expect(parsedEmpty).toEqual(parsedWithout);
    if (parsedEmpty.ok) {
      expect(Object.hasOwn(parsedEmpty.value, 'requirements')).toBe(false);
    }
  });

  test.each([
    ['wrong id prefix', { id: 'INC-1' }, 'invalid_value', '/id'],
    ['missing feature', { feature: undefined }, 'traceability_bypass', '/feature'],
    ['empty feature', { feature: '' }, 'traceability_bypass', '/feature'],
    ['non-string feature', { feature: 123 }, 'invalid_value', '/feature'],
    ['wrong-kind feature', { feature: 'SPEC-1' }, 'traceability_bypass', '/feature'],
    ['non-array requirements', { requirements: 'SPEC-1' }, 'invalid_value', '/requirements'],
    ['empty requirement element', { requirements: [''] }, 'invalid_value', '/requirements/0'],
    ['non-string requirement element', { requirements: [true] }, 'invalid_value', '/requirements/0'],
    ['wrong-kind requirement element', { requirements: ['Q-1'] }, 'traceability_bypass', '/requirements/0'],
    ['blank option', { options: ['A', '   '] }, 'invalid_value', '/options/1'],
    ['unknown source', { source: 'guess' }, 'invalid_value', '/source'],
    ['blank answer', { ...validAnsweredQuestion(), answer: '  ' }, 'invalid_value', '/answer'],
    ['blank rationale', { ...validAnsweredQuestion(), rationale: '' }, 'invalid_value', '/rationale'],
    ['blank decidedBy', { ...validAnsweredQuestion(), decidedBy: '\n' }, 'invalid_value', '/decidedBy'],
  ])('rejects invalid fields and refs: %s', (_, override, expectedCode, expectedPointer) => {
    const input: Record<string, unknown> = { ...validOpenQuestion(), ...override };
    for (const [key, value] of Object.entries(override)) {
      if (value === undefined) delete input[key];
    }
    const parsed = parseQuestion(input);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: expectedCode, pointer: expectedPointer },
      ]);
    }
  });

  test('validates present answer fields and ignores omitted or valid ones when status is unknown', () => {
    const invalidPresent = parseQuestion({
      ...validOpenQuestion(),
      status: 'closed',
      answer: '   ',
      answeredAt: '2027-01-15',
    });
    expect(invalidPresent.ok).toBe(false);
    if (!invalidPresent.ok) {
      expect(invalidPresent.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/status' },
        { code: 'invalid_value', pointer: '/answer' },
        { code: 'invalid_value', pointer: '/answeredAt' },
      ]);
      expect(invalidPresent.problems[1]?.message).toBe('空白以外の文字列が必要です');
      expect(invalidPresent.problems[2]?.message).toBe('タイムゾーン付き ISO 8601 日時が必要です');
    }

    const validPresent = parseQuestion({
      ...validAnsweredQuestion(),
      status: 'closed',
    });
    expect(validPresent.ok).toBe(false);
    if (!validPresent.ok) {
      expect(validPresent.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/status' },
      ]);
    }

    const allOmitted = parseQuestion({
      ...validOpenQuestion(),
      status: 'closed',
    });
    expect(allOmitted.ok).toBe(false);
    if (!allOmitted.ok) {
      expect(allOmitted.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/status' },
      ]);
    }
  });

  test('rejects unknown keys and unsupported schemaVersion', () => {
    const unknownKey = parseQuestion({ ...validOpenQuestion(), priority: 'P1' });
    expect(unknownKey.ok).toBe(false);
    if (!unknownKey.ok) {
      expect(unknownKey.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'unknown_key', pointer: '/priority' },
      ]);
    }

    class OptionList extends Array<string> {}
    expect(parseQuestion({ ...validOpenQuestion(), options: new OptionList('A') })).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/options',
          message: '配列である必要があります',
        },
      ],
    });

    const shrinkingOptions: unknown[] = ['A', 'B'];
    Object.defineProperty(shrinkingOptions, 0, {
      enumerable: true,
      get() {
        shrinkingOptions.length = 1;
        return 'A';
      },
    });
    const parsedShrinkingOptions = parseQuestion({
      ...validOpenQuestion(),
      options: shrinkingOptions,
    });
    expect(parsedShrinkingOptions.ok).toBe(false);
    if (!parsedShrinkingOptions.ok) {
      expect(
        parsedShrinkingOptions.problems.map(({ code, pointer }) => ({ code, pointer })),
      ).toEqual([{ code: 'invalid_value', pointer: '/options/1' }]);
    }

    expect(parseQuestion({ ...validOpenQuestion(), schemaVersion: 2 })).toEqual({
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
});
