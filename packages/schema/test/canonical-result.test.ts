import { describe, expect, test } from 'vitest';
import {
  EXECUTION_MODES,
  FAILURE_CLASSIFICATIONS,
  parseCanonicalResult,
  RESULT_STATUSES,
  SCHEMA_VERSION,
  type CanonicalResult,
  type ExecutionMode,
  type FailureClassification,
  type ResultStatus,
} from '../src/index.ts';

function validBase(): CanonicalResult {
  return {
    schemaVersion: SCHEMA_VERSION,
    id: 'RES-0001',
    spec: 'SPEC-bill-01',
    case: 'CASE-0001',
    envKey: 'staging',
    status: 'passed',
    executionMode: 'deterministic',
    modelCalls: 0,
  };
}

function expectedProblems(
  status: ResultStatus,
  executionMode: ExecutionMode,
  modelCalls: number,
  failure: FailureClassification | undefined,
): { code: 'invalid_value'; pointer: string; message: string }[] {
  const problems: { code: 'invalid_value'; pointer: string; message: string }[] = [];
  if (executionMode === 'live_llm') {
    if (modelCalls < 1) {
      problems.push({
        code: 'invalid_value',
        pointer: '/modelCalls',
        message: 'executionMode が live_llm の場合、modelCalls は 1 以上である必要があります',
      });
    }
  } else if (modelCalls !== 0) {
    problems.push({
      code: 'invalid_value',
      pointer: '/modelCalls',
      message:
        'executionMode が deterministic または replay_cache の場合、modelCalls は 0 である必要があります',
    });
  }

  if (failure !== undefined) {
    if (status !== 'failed' && status !== 'blocked') {
      problems.push({
        code: 'invalid_value',
        pointer: '/failure',
        message: 'failure は status が failed または blocked のときだけ指定できます',
      });
    } else if (failure === 'runner_infra' && status !== 'blocked') {
      problems.push({
        code: 'invalid_value',
        pointer: '/failure',
        message: 'failure が runner_infra の場合、status は blocked である必要があります',
      });
    }
  }
  return problems;
}

describe('CanonicalResult schema', () => {
  test('exports canonical enumerations', () => {
    expect(RESULT_STATUSES).toEqual(['passed', 'failed', 'blocked', 'skipped']);
    expect(EXECUTION_MODES).toEqual(['deterministic', 'replay_cache', 'live_llm']);
    expect(FAILURE_CLASSIFICATIONS).toEqual(['product_defect_candidate', 'runner_infra']);
  });

  test('verifies all 72 combinations of status x executionMode x modelCalls x failure (21 accepted, 51 rejected)', () => {
    const failures: readonly (FailureClassification | undefined)[] = [
      undefined,
      'product_defect_candidate',
      'runner_infra',
    ];
    const callCounts = [0, 1] as const;

    let total = 0;
    let accepted = 0;
    let rejected = 0;

    for (const status of RESULT_STATUSES) {
      for (const executionMode of EXECUTION_MODES) {
        for (const modelCalls of callCounts) {
          for (const failure of failures) {
            total += 1;
            const input: Record<string, unknown> = {
              ...validBase(),
              status,
              executionMode,
              modelCalls,
              ...(failure === undefined ? {} : { failure }),
            };
            const expected = expectedProblems(status, executionMode, modelCalls, failure);
            const parsed = parseCanonicalResult(input);

            if (expected.length === 0) {
              accepted += 1;
              expect(parsed).toEqual({ ok: true, value: input });
            } else {
              rejected += 1;
              expect(parsed).toEqual({ ok: false, problems: expected });
            }
          }
        }
      }
    }

    expect(total).toBe(72);
    expect(accepted).toBe(21);
    expect(rejected).toBe(51);
  });

  test('accepts live_llm with modelCalls > 1, REQ-* spec, and explicit undefined failure', () => {
    const multiCall = parseCanonicalResult({
      ...validBase(),
      spec: 'REQ-01',
      executionMode: 'live_llm',
      modelCalls: 3,
      failure: undefined,
    });
    expect(multiCall.ok).toBe(true);
    if (multiCall.ok) {
      expect(multiCall.value.spec).toBe('REQ-01');
      expect(multiCall.value.modelCalls).toBe(3);
      expect(multiCall.value.failure).toBeUndefined();
      expect(Object.hasOwn(multiCall.value, 'failure')).toBe(false);
    }
  });

  test('reports cross-field inconsistencies independently even when other fields have type errors', () => {
    const parsed = parseCanonicalResult({
      ...validBase(),
      id: 123,
      status: 'passed',
      executionMode: 'live_llm',
      modelCalls: 0,
      failure: 'runner_infra',
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/id' },
        { code: 'invalid_value', pointer: '/modelCalls' },
        { code: 'invalid_value', pointer: '/failure' },
      ]);
      expect(parsed.problems[1]!.message).toBe(
        'executionMode が live_llm の場合、modelCalls は 1 以上である必要があります',
      );
      expect(parsed.problems[2]!.message).toBe(
        'failure は status が failed または blocked のときだけ指定できます',
      );
    }

    const invalidStatusWithFailure = parseCanonicalResult({
      ...validBase(),
      status: 'errored',
      executionMode: 'deterministic',
      modelCalls: 1,
      failure: 'runner_infra',
    });
    expect(invalidStatusWithFailure.ok).toBe(false);
    if (!invalidStatusWithFailure.ok) {
      expect(
        invalidStatusWithFailure.problems.map(({ code, pointer }) => ({ code, pointer })),
      ).toEqual([
        { code: 'invalid_value', pointer: '/status' },
        { code: 'invalid_value', pointer: '/modelCalls' },
      ]);
    }

    const invalidModeWithNegativeCalls = parseCanonicalResult({
      ...validBase(),
      status: 'passed',
      executionMode: 'live_llm',
      modelCalls: -1,
      failure: 'bogus',
    });
    expect(invalidModeWithNegativeCalls.ok).toBe(false);
    if (!invalidModeWithNegativeCalls.ok) {
      expect(
        invalidModeWithNegativeCalls.problems.map(({ code, pointer }) => ({ code, pointer })),
      ).toEqual([
        { code: 'invalid_value', pointer: '/modelCalls' },
        { code: 'invalid_value', pointer: '/failure' },
      ]);
    }

    const invalidModeWithNonIntegerCalls = parseCanonicalResult({
      ...validBase(),
      executionMode: 'live_llm',
      modelCalls: 0.5,
    });
    expect(invalidModeWithNonIntegerCalls.ok).toBe(false);
    if (!invalidModeWithNonIntegerCalls.ok) {
      expect(
        invalidModeWithNonIntegerCalls.problems.map(({ code, pointer }) => ({ code, pointer })),
      ).toEqual([{ code: 'invalid_value', pointer: '/modelCalls' }]);
    }

    const invalidModeWithStringCalls = parseCanonicalResult({
      ...validBase(),
      executionMode: 'bogus',
      modelCalls: 1,
    });
    expect(invalidModeWithStringCalls.ok).toBe(false);
    if (!invalidModeWithStringCalls.ok) {
      expect(
        invalidModeWithStringCalls.problems.map(({ code, pointer }) => ({ code, pointer })),
      ).toEqual([{ code: 'invalid_value', pointer: '/executionMode' }]);
    }
  });

  test.each([
    ['null', null],
    ['undefined', undefined],
    ['array', []],
    ['string', 'RES-0001'],
    ['number', 123],
    ['boolean', true],
  ])('rejects non-record top-level input: %s', (_, raw) => {
      expect(parseCanonicalResult(raw)).toEqual({
        ok: false,
        problems: [
          {
            code: 'invalid_value',
            pointer: '',
            message: 'オブジェクトである必要があります',
          },
        ],
      });
    },
  );

  test.each([
    ['missing', (() => { const { schemaVersion: _, ...rest } = validBase(); return rest; })()],
    ['version 0', { ...validBase(), schemaVersion: 0 }],
    ['version 2', { ...validBase(), schemaVersion: 2 }],
    ['string version', { ...validBase(), schemaVersion: '1' }],
    ['null version', { ...validBase(), schemaVersion: null }],
  ])('rejects unsupported schemaVersion: %s', (_, raw) => {
    expect(parseCanonicalResult(raw)).toEqual({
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

  test('reports unknown_key with escaped RFC 6901 pointers for unrecognized keys', () => {
    expect(
      parseCanonicalResult({
        ...validBase(),
        extraKey: true,
        'a/b~c': 'escaped',
      }),
    ).toEqual({
      ok: false,
      problems: [
        { code: 'unknown_key', pointer: '/extraKey', message: '未定義のキーです: extraKey' },
        { code: 'unknown_key', pointer: '/a~1b~0c', message: '未定義のキーです: a/b~c' },
      ],
    });
  });

  test.each([
    ['id wrong prefix', { id: 'REQ-0001' }, '/id', 'RES- で始まる識別子が必要です'],
    ['id empty body', { id: 'RES-' }, '/id', 'RES- で始まる識別子が必要です'],
    ['id non-string', { id: 1 }, '/id', undefined],
    ['spec wrong prefix', { spec: 'FEAT-01' }, '/spec', 'REQ- または SPEC- で始まる識別子が必要です'],
    ['spec empty body', { spec: 'SPEC-' }, '/spec', 'REQ- または SPEC- で始まる識別子が必要です'],
    ['case wrong prefix', { case: 'RES-0001' }, '/case', 'CASE- で始まる識別子が必要です'],
    ['case empty body', { case: 'CASE-' }, '/case', 'CASE- で始まる識別子が必要です'],
    ['envKey empty', { envKey: '' }, '/envKey', '空白以外の文字列が必要です'],
    ['envKey whitespace only', { envKey: ' \t\n ' }, '/envKey', '空白以外の文字列が必要です'],
    ['envKey non-string', { envKey: 42 }, '/envKey', undefined],
    ['status unknown', { status: 'errored' }, '/status', undefined],
    ['executionMode unknown', { executionMode: 'manual' }, '/executionMode', undefined],
    ['modelCalls negative', { modelCalls: -1 }, '/modelCalls', '0 以上の整数である必要があります'],
    ['modelCalls decimal', { modelCalls: 0.5 }, '/modelCalls', undefined],
    ['modelCalls live_llm decimal', { executionMode: 'live_llm', modelCalls: 1.5 }, '/modelCalls', undefined],
    ['modelCalls NaN', { modelCalls: Number.NaN }, '/modelCalls', undefined],
    ['modelCalls Infinity', { modelCalls: Number.POSITIVE_INFINITY }, '/modelCalls', undefined],
    ['modelCalls -Infinity', { modelCalls: Number.NEGATIVE_INFINITY }, '/modelCalls', undefined],
    ['modelCalls unsafe integer', { executionMode: 'live_llm', modelCalls: Number.MAX_SAFE_INTEGER + 1 }, '/modelCalls', undefined],
    ['modelCalls string', { modelCalls: '0' }, '/modelCalls', undefined],
    ['failure unknown', { status: 'failed', failure: 'timeout' }, '/failure', undefined],
    ['failure null', { status: 'failed', failure: null }, '/failure', undefined],
  ])('rejects invalid field value: %s', (_, override, expectedPointer, expectedMessage) => {
    const parsed = parseCanonicalResult({ ...validBase(), ...override });
    expect(parsed).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: expectedPointer,
          message: expectedMessage ?? expect.any(String),
        },
      ],
    });
  });

  test('reports negative modelCalls even when executionMode is also invalid', () => {
    const parsed = parseCanonicalResult({
      ...validBase(),
      executionMode: 'manual',
      modelCalls: -1,
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problems.map((problem) => ({ code: problem.code, pointer: problem.pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/executionMode' },
        { code: 'invalid_value', pointer: '/modelCalls' },
      ]);
    }
  });
});
