import { describe, expect, test } from 'vitest';
import {
  AUDIT_ROLE,
  DECISION_OUTCOMES,
  GATE_KINDS,
  parseDecision,
  parseDecisionAudit,
  SCHEMA_VERSION,
  type DecisionRecord,
  type GateKind,
  type WatchBaseline,
} from '../src/index.ts';

const VALID_SHA256 = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';

function gateIdFor(gate: GateKind): string {
  switch (gate) {
    case 'gate1':
      return 'GATE1-billing-coupon';
    case 'gate2':
      return 'GATE2-billing-coupon';
    case 'gate1+2':
      return 'GATE12-billing-coupon';
  }
}

function validGate2Approved(): DecisionRecord {
  return {
    schemaVersion: SCHEMA_VERSION,
    id: 'GATE2-billing-coupon',
    gate: 'gate2',
    feature: 'FEAT-billing-coupon',
    outcome: 'approved',
    decidedBy: 'rym',
    decidedAt: '2027-01-16T10:00:00+09:00',
    inputHashes: {
      'qa/features/billing-coupon.yaml': VALID_SHA256,
    },
    prerequisiteDecisionId: 'GATE1-billing-coupon',
    baseline: { commit: '4e1203c0000000000000000000000000000000aa' },
    questions: ['Q-a8f3c1'],
    defeaters: ['DEF-bill-01', 'DEF-bill-02'],
    incompleteness: ['INC-72b0e4'],
    audit: {
      role: AUDIT_ROLE,
      iterationCount: 2,
      inputHashes: {
        'qa/features/billing-coupon.yaml': VALID_SHA256,
      },
      unresolvedFindings: { P0: 0, P1: 0, minor: 1 },
    },
    note: '送料の判定と端数丸め受容を確認した',
  };
}

describe('parseDecision', () => {
  test('exports decision enumerations and audit role', () => {
    expect(DECISION_OUTCOMES).toEqual(['approved', 'rejected']);
    expect(AUDIT_ROLE).toBe('redteam-auditor');
  });

  test('verifies all 12 combinations of gate (3) x outcome (2) x prerequisiteDecisionId (2) (7 accepted, 5 rejected)', () => {
    let total = 0;
    let accepted = 0;
    let rejected = 0;

    for (const gate of GATE_KINDS) {
      for (const outcome of DECISION_OUTCOMES) {
        for (const hasPrerequisite of [false, true]) {
          total += 1;
          const input: Record<string, unknown> = {
            schemaVersion: SCHEMA_VERSION,
            id: gateIdFor(gate),
            gate,
            feature: 'FEAT-billing-coupon',
            outcome,
            decidedBy: 'rym',
            decidedAt: '2027-01-16T10:00:00+09:00',
            inputHashes: {},
            ...(hasPrerequisite ? { prerequisiteDecisionId: 'GATE1-billing-coupon' } : {}),
          };
          const parsed = parseDecision(input);

          if (gate === 'gate2' && outcome === 'approved') {
            if (hasPrerequisite) {
              accepted += 1;
              expect(parsed).toEqual({ ok: true, value: input });
            } else {
              rejected += 1;
              expect(parsed).toEqual({
                ok: false,
                problems: [
                  {
                    code: 'traceability_bypass',
                    pointer: '/prerequisiteDecisionId',
                    message: '必須の参照（GATE1-）が未指定または空です',
                  },
                ],
              });
            }
          } else if (gate === 'gate2' && outcome === 'rejected') {
            accepted += 1;
            expect(parsed).toEqual({ ok: true, value: input });
          } else if (!hasPrerequisite) {
            accepted += 1;
            expect(parsed).toEqual({ ok: true, value: input });
          } else {
            rejected += 1;
            expect(parsed).toEqual({
              ok: false,
              problems: [
                {
                  code: 'invalid_value',
                  pointer: '/prerequisiteDecisionId',
                  message: `${gate} では prerequisiteDecisionId を指定できません`,
                },
              ],
            });
          }
        }
      }
    }

    expect(total).toBe(12);
    expect(accepted).toBe(7);
    expect(rejected).toBe(5);
  });

  test('accepts full gate2 approved record with all optional sections', () => {
    const input = validGate2Approved();
    expect(parseDecision(input)).toEqual({ ok: true, value: input });
  });

  test('preserves the policy evidence needed to validate a historical transition', () => {
    const policyReview = {
      previousDecisionId: 'GATE1-previous',
      additionalDecisionIds: ['GATE12-prior'],
      reason: '料金体系の改定',
      lostGuarantee: '旧料金の一意性',
      alternativeVerification: '旧契約を手作業で照合する',
      mappings: [{ from: { modelId: 'MODEL-bill', functionId: 'legacy' }, to: [] }],
    };
    const record = {
      schemaVersion: 1, id: 'GATE1-next', gate: 'gate1', feature: 'FEAT-bill',
      outcome: 'approved', decidedBy: '担当者', decidedAt: '2027-01-15T00:00Z',
      inputHashes: {}, formalTargets: [], policyReview,
    };
    expect(parseDecision(record)).toStrictEqual({ ok: true, value: record });
    expect(parseDecision({
      ...record, policyReview: { ...policyReview, reason: '', extra: true },
    })).toMatchObject({
      ok: false,
      problems: [
        { code: 'invalid_value', pointer: '/policyReview/reason' },
        { code: 'unknown_key', pointer: '/policyReview/extra' },
      ],
    });
  });

  test.each([null, false, 'audit', 42, new Date(0)])('rejects non-record audit input %j', (value) => {
    expect(parseDecisionAudit(value)).toStrictEqual({
      ok: false, problems: [{ code: 'invalid_value', pointer: '', message: 'オブジェクトである必要があります' }],
    });
  });

  test('validates reconfirmed watch decisions and the recovered nonempty range', () => {
    const baseline = {
      previousPaths: ['lib/**'], currentPaths: ['src/**'], method: 'raw', digest: VALID_SHA256,
      reconfirmedDecisionIds: ['GATE2-a', 'GATE12-b'],
    };
    const record = { ...validGate2Approved(), baseline };
    expect(parseDecision(record)).toStrictEqual({ ok: true, value: record });
    const one = { ...record, baseline: { ...baseline, reconfirmedDecisionIds: ['GATE12-b'] } };
    expect(parseDecision(one)).toStrictEqual({ ok: true, value: one });
    const check = (fields: object) => parseDecision({ ...record, baseline: { ...baseline, ...fields } });
    expect(check({ previousPaths: [] })).toStrictEqual({
      ok: false, problems: [{
        code: 'traceability_bypass', pointer: '/baseline/previousPaths',
        message: '再確認する旧監視パスが 1 件以上必要です',
      }],
    });
    expect(check({ previousPaths: [], digest: 42 })).toMatchObject({
      ok: false,
      problems: [
        { code: 'invalid_value', pointer: '/baseline/digest' },
        { code: 'traceability_bypass', pointer: '/baseline/previousPaths' },
      ],
    });
    expect(check({ previousPaths: '' })).toMatchObject({
      ok: false, problems: [{ code: 'invalid_value', pointer: '/baseline/previousPaths' }],
    });
    expect(check({ previousPaths: [], reconfirmedDecisionIds: 'GATE2-a' })).toMatchObject({
      ok: false, problems: [{ code: 'invalid_value', pointer: '/baseline/reconfirmedDecisionIds' }],
    });
    expect(check({ reconfirmedDecisionIds: [] })).toStrictEqual({
      ok: false, problems: [{
        code: 'traceability_bypass', pointer: '/baseline/reconfirmedDecisionIds',
        message: '必須の参照一覧（GATE2- または GATE12-）は 1 件以上必要です',
      }],
    });
    expect(check({ reconfirmedDecisionIds: ['GATE1-x', 42, ''] })).toMatchObject({
      ok: false,
      problems: [
        {
          code: 'traceability_bypass', pointer: '/baseline/reconfirmedDecisionIds/0',
          message: 'GATE2- または GATE12- で始まる識別子が必要です',
        },
        { code: 'invalid_value', pointer: '/baseline/reconfirmedDecisionIds/1' },
        { code: 'invalid_value', pointer: '/baseline/reconfirmedDecisionIds/2' },
      ],
    });
  });

  test('reports an invalid proof as a diagnostic without throwing', () => {
    const input = { ...validGate2Approved(), proof: { status: 'valid', digest: 'not-a-digest' } };
    expect(() => parseDecision(input)).not.toThrow();
    expect(parseDecision({ ...input, proof: 'valid' })).toMatchObject({
      ok: false, problems: [{ code: 'invalid_value', pointer: '/proof', message: 'オブジェクトである必要があります' }],
    });
    expect(parseDecision(input)).toEqual({
      ok: false, problems: [{
        code: 'invalid_value', pointer: '/proof/digest', message: 'SHA-256（小文字16進64桁）が必要です',
      }],
    });
  });

  test('preserves the complete review baseline and proof identity', () => {
    const baseline: WatchBaseline = {
      previousPaths: ['apps/**', 'lib/**'],
      currentPaths: ['apps/cart/**'],
      method: 'git',
      digest: VALID_SHA256,
    };
    const input = {
      ...validGate2Approved(),
      baseline,
      proof: { status: 'valid', digest: 'a'.repeat(64) },
    };
    expect(parseDecision(input)).toStrictEqual({ ok: true, value: input });
    const first = { ...input, baseline: { ...baseline, previousPaths: [], method: 'raw' } };
    expect(parseDecision(first)).toStrictEqual({ ok: true, value: first });
  });

  test.each([
    [{ previousPaths: undefined }, '/previousPaths'],
    [{ previousPaths: ['  '] }, '/previousPaths/0'],
    [{ currentPaths: undefined }, '/currentPaths'],
    [{ currentPaths: [] }, '/currentPaths'],
    [{ currentPaths: [''] }, '/currentPaths/0'],
    [{ method: 'unknown' }, '/method'],
    [{ digest: VALID_SHA256.toUpperCase() }, '/digest'],
    [{ digest: 'sha256:deadbeef' }, '/digest'],
  ] as const)('rejects malformed watch baseline %o', (override, path) => {
    const baseline = {
      previousPaths: [],
      currentPaths: ['src/**'],
      method: 'git',
      digest: VALID_SHA256,
      ...override,
    };
    expect(parseDecision({ ...validGate2Approved(), baseline })).toMatchObject({
      ok: false,
      problems: [{ code: 'invalid_value', pointer: `/baseline${path}`, message: expect.stringMatching(/\S/) }],
    });
  });

  test.each([
    [{ previousPaths: [] }, ['/currentPaths', '/method']],
    [{ currentPaths: ['src/**'] }, ['/previousPaths', '/method']],
    [{ method: 'raw' }, ['/previousPaths', '/currentPaths']],
    [{ reconfirmedDecisionIds: ['GATE2-prior'] }, ['/previousPaths', '/currentPaths', '/method']],
  ] as const)('never accepts partial watch metadata as a legacy digest %o', (fields, paths) => {
    expect(parseDecision({ ...validGate2Approved(), baseline: { digest: VALID_SHA256, ...fields } })).toMatchObject({
      ok: false,
      problems: paths.map((path) => ({ code: 'invalid_value', pointer: `/baseline${path}` })),
    });
  });

  test('requires a digest and forbids a commit on a watch baseline', () => {
    const paths = { previousPaths: [], currentPaths: ['src/**'], method: 'raw' };
    expect(parseDecision({
      ...validGate2Approved(), baseline: { ...paths, currentPaths: [], digest: VALID_SHA256 },
    })).toMatchObject({
      ok: false, problems: [{
        code: 'invalid_value', pointer: '/baseline/currentPaths', message: '現在の監視パスが 1 件以上必要です',
      }],
    });
    expect(parseDecision({ ...validGate2Approved(), baseline: paths })).toMatchObject({
      ok: false,
      problems: [{ code: 'invalid_value', pointer: '/baseline/digest' }],
    });
    expect(parseDecision({
      ...validGate2Approved(),
      baseline: { ...paths, digest: VALID_SHA256, commit: 'legacy' },
    })).toMatchObject({
      ok: false,
      problems: [{ code: 'unknown_key', pointer: '/baseline/commit' }],
    });
  });

  test.each(['not_required', 'disconnected', 'incomplete'])('preserves a %s proof without a digest', (status) => {
    const input = { ...validGate2Approved(), proof: { status } };
    expect(parseDecision(input)).toStrictEqual({ ok: true, value: input });
    expect(parseDecision({ ...input, proof: { status, digest: VALID_SHA256 } })).toMatchObject({
      ok: false,
      problems: [{ code: 'unknown_key', pointer: '/proof/digest' }],
    });
  });

  test.each([
    [{ status: 'valid' }, '/proof/digest'],
    [{ status: 'valid', digest: VALID_SHA256.toUpperCase() }, '/proof/digest'],
    [{ status: 'stale' }, '/proof/status'],
    [new (class Proof { status = 'incomplete'; })(), '/proof'],
    [undefined, '/proof'],
  ] as const)('rejects an invalid proof %o', (proof, pointer) => {
    expect(parseDecision({ ...validGate2Approved(), proof })).toMatchObject({
      ok: false,
      problems: [{ code: 'invalid_value', pointer, message: expect.stringMatching(/\S/) }],
    });
  });

  test('retains approved policies and rejects missing or duplicate policies', () => {
    const target = { modelId: 'MODEL-cart', functionId: 'total', requirements: ['REQ-cart'] };
    const approved = { ...target, policy: 'required' } as const;
    const input: DecisionRecord = {
      schemaVersion: SCHEMA_VERSION,
      gate: 'gate1',
      id: 'GATE1-cart',
      feature: 'FEAT-cart',
      decidedBy: 'qa',
      decidedAt: '2027-01-16T10:00:00+09:00',
      outcome: 'approved',
      inputHashes: {},
      formalTargets: [approved, { ...target, functionId: 'tax', policy: 'diagnostic' }],
    };
    expect(parseDecision(input)).toStrictEqual({ ok: true, value: input });
    expect(parseDecision({ ...input, formalTargets: [target] })).toMatchObject({
      ok: false,
      problems: [{ code: 'invalid_value', pointer: '/formalTargets/0/policy' }],
    });
    expect(parseDecision({ ...input, formalTargets: [approved, approved] })).toMatchObject({
      ok: false,
      problems: [{
        code: 'duplicate_id', pointer: '/formalTargets/1', message: expect.stringMatching(/モデル.*対象関数.*重複/),
      }],
    });
  });

  test('keeps the verified audit hashes independent of later edits', () => {
    const inputHashes = { 'qa/cart.yaml': VALID_SHA256 };
    const parsed = parseDecisionAudit({ ...validGate2Approved().audit, inputHashes });
    inputHashes['qa/cart.yaml'] = 'invalid';
    expect(parsed).toMatchObject({ ok: true, value: { inputHashes: { 'qa/cart.yaml': VALID_SHA256 } } });
  });

  test('reads both audit formats alone and within a decision without dropping evidence', () => {
    const original = validGate2Approved().audit!;
    const extended = {
      ...original,
      independentExpectations: ['送料は割引前の金額で決める'],
      rationale: ['仕様第1版', '規約第2項'],
      discrepancies: [],
      unverified: ['クーポン併用時'],
    };
    for (const audit of [original, extended, { ...extended, rationale: ['規約第3項'] }]) {
      expect(parseDecisionAudit(audit)).toStrictEqual({ ok: true, value: audit });
      const input = { ...validGate2Approved(), audit };
      expect(parseDecision(input)).toStrictEqual({ ok: true, value: input });
    }
  });

  test.each([
    [{ extra: 1 }, 'unknown_key', '/extra'],
    [{ role: 'owner' }, 'invalid_value', '/role'],
    [{ independentExpectations: [' '] }, 'invalid_value', '/independentExpectations/0'],
    [{ rationale: ['A', ''] }, 'invalid_value', '/rationale/1'],
    [{ discrepancies: [0] }, 'invalid_value', '/discrepancies/0'],
    [{ unverified: 'pending' }, 'invalid_value', '/unverified'],
    [{ rationale: undefined }, 'invalid_value', '/rationale'],
  ] as const)('rejects invalid audit fields in both contexts %o', (override, code, pointer) => {
    const audit = { ...validGate2Approved().audit, ...override };
    expect(parseDecisionAudit(audit)).toMatchObject({ ok: false, problems: [{ code, pointer }] });
    expect(parseDecision({ ...validGate2Approved(), audit })).toMatchObject({
      ok: false,
      problems: [{ code, pointer: `/audit${pointer}` }],
    });
  });

  test('enforces prerequisiteDecisionId reference priority on approved gate2', () => {
    const cases: readonly [string, unknown, 'traceability_bypass' | 'invalid_value', string][] = [
      ['empty string', '', 'traceability_bypass', '必須の参照（GATE1-）が未指定または空です'],
      ['number', 123, 'invalid_value', '文字列である必要があります'],
      ['null', null, 'invalid_value', '文字列である必要があります'],
      ['wrong prefix GATE2-*', 'GATE2-billing-coupon', 'traceability_bypass', 'GATE1- で始まる識別子が必要です'],
      ['wrong prefix GATE12-*', 'GATE12-billing-coupon', 'traceability_bypass', 'GATE1- で始まる識別子が必要です'],
      ['empty body GATE1-', 'GATE1-', 'traceability_bypass', 'GATE1- で始まる識別子が必要です'],
    ];
    for (const [, value, expectedCode, expectedMessage] of cases) {
      const parsed = parseDecision({
        ...validGate2Approved(),
        prerequisiteDecisionId: value,
      });
      expect(parsed).toEqual({
        ok: false,
        problems: [
          {
            code: expectedCode,
            pointer: '/prerequisiteDecisionId',
            message: expectedMessage,
          },
        ],
      });
    }
  });

  test('enforces optional scalar reference priority on rejected gate2 prerequisiteDecisionId', () => {
    const baseRejected = {
      ...validGate2Approved(),
      outcome: 'rejected' as const,
    };

    const cases: readonly [string, unknown, 'traceability_bypass' | 'invalid_value', string][] = [
      ['empty string', '', 'invalid_value', '空でない文字列である必要があります'],
      ['number', 123, 'invalid_value', '空でない文字列である必要があります'],
      ['null', null, 'invalid_value', '空でない文字列である必要があります'],
      ['wrong prefix GATE2-*', 'GATE2-billing-coupon', 'traceability_bypass', 'GATE1- で始まる識別子が必要です'],
      ['wrong prefix FEAT-*', 'FEAT-billing-coupon', 'traceability_bypass', 'GATE1- で始まる識別子が必要です'],
    ];
    for (const [, value, expectedCode, expectedMessage] of cases) {
      const parsed = parseDecision({
        ...baseRejected,
        prerequisiteDecisionId: value,
      });
      expect(parsed).toEqual({
        ok: false,
        problems: [
          {
            code: expectedCode,
            pointer: '/prerequisiteDecisionId',
            message: expectedMessage,
          },
        ],
      });
    }

    expect(
      parseDecision({ ...baseRejected, prerequisiteDecisionId: 'GATE1-billing-coupon' }).ok,
    ).toBe(true);
  });

  test.each([
    ['gate1 with GATE2-* id', 'gate1', 'GATE2-x', 'GATE1-'],
    ['gate1 with GATE12-* id', 'gate1', 'GATE12-x', 'GATE1-'],
    ['gate2 with GATE1-* id', 'gate2', 'GATE1-x', 'GATE2-'],
    ['gate1+2 with GATE1-* id', 'gate1+2', 'GATE1-x', 'GATE12-'],
    ['gate1+2 with GATE2-* id', 'gate1+2', 'GATE2-x', 'GATE12-'],
    ['gate2 with empty body GATE2-', 'gate2', 'GATE2-', 'GATE2-'],
  ] as const)('rejects id prefix mismatch with gate: %s', (_, gate, id, expectedPrefix) => {
    const input: Record<string, unknown> = {
      ...validGate2Approved(),
      gate,
      id,
    };
    if (gate !== 'gate2') delete input.prerequisiteDecisionId;
    const parsed = parseDecision(input);
    expect(parsed).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/id',
          message: `${expectedPrefix} で始まる識別子が必要です`,
        },
      ],
    });
  });

  test('validates id against any gate prefix and treats prerequisiteDecisionId as optional when gate itself is invalid', () => {
    const validIdBadGateNoPrereq: Record<string, unknown> = {
      ...validGate2Approved(),
      gate: 'gate3',
      id: 'GATE1-billing-coupon',
    };
    delete validIdBadGateNoPrereq.prerequisiteDecisionId;
    const parsedValidIdNoPrereq = parseDecision(validIdBadGateNoPrereq);
    expect(parsedValidIdNoPrereq.ok).toBe(false);
    if (!parsedValidIdNoPrereq.ok) {
      expect(
        parsedValidIdNoPrereq.problems.map(({ code, pointer }) => ({ code, pointer })),
      ).toEqual([{ code: 'invalid_value', pointer: '/gate' }]);
    }

    const badIdBadGate = parseDecision({
      ...validGate2Approved(),
      gate: 'gate3',
      id: 'FEAT-billing-coupon',
    });
    expect(badIdBadGate.ok).toBe(false);
    if (!badIdBadGate.ok) {
      expect(badIdBadGate.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/gate' },
        { code: 'invalid_value', pointer: '/id' },
      ]);
      expect(badIdBadGate.problems[1]?.message).toBe(
        'GATE1-、GATE2- または GATE12- で始まる識別子が必要です',
      );
    }
  });

  test('rejects date-only and timezone-less decidedAt', () => {
    for (const decidedAt of ['2027-01-16', '2027-01-16T10:00:00', '2027-02-29T10:00:00Z']) {
      const parsed = parseDecision({ ...validGate2Approved(), decidedAt });
      expect(parsed).toEqual({
        ok: false,
        problems: [
          {
            code: 'invalid_value',
            pointer: '/decidedAt',
            message: 'タイムゾーン付き ISO 8601 日時が必要です',
          },
        ],
      });
    }
  });

  test('validates inputHashes: empty, #plan suffix, invalid hex, blank key, non-object', () => {
    expect(parseDecision({ ...validGate2Approved(), inputHashes: {} }).ok).toBe(true);
    expect(
      parseDecision({
        ...validGate2Approved(),
        inputHashes: { 'a.yml': VALID_SHA256, 'qa/features/billing-coupon.yaml#plan': VALID_SHA256 },
      }).ok,
    ).toBe(true);

    const uppercaseHex = parseDecision({
      ...validGate2Approved(),
      inputHashes: { 'qa/features/billing-coupon.yaml': VALID_SHA256.toUpperCase() },
    });
    expect(uppercaseHex).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/inputHashes/qa~1features~1billing-coupon.yaml',
          message: 'SHA-256（小文字16進64桁）が必要です',
        },
      ],
    });

    const shortHex = parseDecision({
      ...validGate2Approved(),
      inputHashes: { 'qa/features/billing-coupon.yaml': VALID_SHA256.slice(0, 63) },
    });
    expect(shortHex).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/inputHashes/qa~1features~1billing-coupon.yaml',
          message: 'SHA-256（小文字16進64桁）が必要です',
        },
      ],
    });

    const blankKey = parseDecision({
      ...validGate2Approved(),
      inputHashes: {
        '   ': VALID_SHA256,
        '': VALID_SHA256,
        '\0': VALID_SHA256,
        'qa/features/\0bad.yaml': VALID_SHA256,
        '#plan': VALID_SHA256,
        '   #plan': VALID_SHA256,
        '\u0085#plan': VALID_SHA256,
        'qa/a.yaml': 123,
      },
    });
    expect(blankKey).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/inputHashes/   ',
          message: '有効なパスキーが必要です',
        },
        {
          code: 'invalid_value',
          pointer: '/inputHashes/',
          message: '有効なパスキーが必要です',
        },
        {
          code: 'invalid_value',
          pointer: '/inputHashes/\0',
          message: '有効なパスキーが必要です',
        },
        {
          code: 'invalid_value',
          pointer: '/inputHashes/qa~1features~1\0bad.yaml',
          message: '有効なパスキーが必要です',
        },
        {
          code: 'invalid_value',
          pointer: '/inputHashes/#plan',
          message: '有効なパスキーが必要です',
        },
        {
          code: 'invalid_value',
          pointer: '/inputHashes/   #plan',
          message: '有効なパスキーが必要です',
        },
        {
          code: 'invalid_value',
          pointer: '/inputHashes/\u0085#plan',
          message: '有効なパスキーが必要です',
        },
        {
          code: 'invalid_value',
          pointer: '/inputHashes/qa~1a.yaml',
          message: 'SHA-256（小文字16進64桁）が必要です',
        },
      ],
    });

    const badAuditInputHashes = parseDecision({
      ...validGate2Approved(),
      audit: {
        role: 'redteam-auditor',
        iterationCount: 1,
        inputHashes: { '\0': VALID_SHA256, '#plan': VALID_SHA256 },
        unresolvedFindings: { P0: 0, P1: 0, minor: 0 },
      },
    });
    expect(badAuditInputHashes).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/audit/inputHashes/\0',
          message: '有効なパスキーが必要です',
        },
        {
          code: 'invalid_value',
          pointer: '/audit/inputHashes/#plan',
          message: '有効なパスキーが必要です',
        },
      ],
    });

    for (const nonRecord of [['not-a-record'], new Map([['qa/a.yaml', 'invalid']]), new Date(), new Set()]) {
      const parsedNonRecord = parseDecision({
        ...validGate2Approved(),
        inputHashes: nonRecord,
      });
      expect(parsedNonRecord).toEqual({
        ok: false,
        problems: [
          {
            code: 'invalid_value',
            pointer: '/inputHashes',
            message: 'オブジェクトである必要があります',
          },
        ],
      });
    }

    expect(parseDecision(new Map())).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '',
          message: 'オブジェクトである必要があります',
        },
      ],
    });

    const nullProtoRecord = Object.assign(Object.create(null) as Record<string, unknown>, validGate2Approved());
    expect(parseDecision(nullProtoRecord).ok).toBe(true);

    const dateBaselineAndMapAudit = parseDecision({
      ...validGate2Approved(),
      baseline: new Date(0),
      audit: new Map(),
    });
    expect(dateBaselineAndMapAudit).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/baseline',
          message: 'オブジェクトである必要があります',
        },
        {
          code: 'invalid_value',
          pointer: '/audit',
          message: 'オブジェクトである必要があります',
        },
      ],
    });
  });

  test('validates baseline XOR (commit only, digest only, both, neither, unknown key)', () => {
    const commitOnly = parseDecision({
      ...validGate2Approved(),
      baseline: { commit: 'abc1234' },
    });
    expect(commitOnly.ok).toBe(true);
    if (commitOnly.ok) {
      expect(commitOnly.value.baseline).toEqual({ commit: 'abc1234' });
    }

    const digestOnly = parseDecision({
      ...validGate2Approved(),
      baseline: { digest: 'sha256:deadbeef' },
    });
    expect(digestOnly.ok).toBe(true);
    if (digestOnly.ok) {
      expect(digestOnly.value.baseline).toEqual({ digest: 'sha256:deadbeef' });
    }

    const both = parseDecision({
      ...validGate2Approved(),
      baseline: { commit: 'abc1234', digest: 'sha256:deadbeef' },
    });
    expect(both).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/baseline',
          message: 'baseline には commit と digest のどちらか一方だけを指定してください',
        },
      ],
    });

    const neither = parseDecision({
      ...validGate2Approved(),
      baseline: {},
    });
    expect(neither).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/baseline',
          message: 'baseline には commit と digest のどちらか一方だけを指定してください',
        },
      ],
    });

    const unknownKey = parseDecision({
      ...validGate2Approved(),
      baseline: { commit: 'abc1234', branch: 'main' },
    });
    expect(unknownKey.ok).toBe(false);
    if (!unknownKey.ok) {
      expect(unknownKey.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'unknown_key', pointer: '/baseline/branch' },
      ]);
    }

    const nonRecordBaseline = parseDecision({
      ...validGate2Approved(),
      baseline: 'abc1234',
    });
    expect(nonRecordBaseline.ok).toBe(false);
    if (!nonRecordBaseline.ok) {
      expect(nonRecordBaseline.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/baseline' },
      ]);
    }
  });

  test('validates audit role, iterationCount boundaries (0, 1, 3, 4, 1.5), inputHashes, and unresolvedFindings', () => {
    const validAuditBase = validGate2Approved().audit!;
    for (const iterationCount of [1, 2, 3]) {
      expect(
        parseDecision({
          ...validGate2Approved(),
          audit: { ...validAuditBase, iterationCount },
        }).ok,
      ).toBe(true);
    }

    for (const iterationCount of [0, 4, -1]) {
      expect(
        parseDecision({
          ...validGate2Approved(),
          audit: { ...validAuditBase, iterationCount },
        }),
      ).toEqual({
        ok: false,
        problems: [
          {
            code: 'invalid_value',
            pointer: '/audit/iterationCount',
            message: '1 以上 3 以下の整数である必要があります',
          },
        ],
      });
    }

    for (const iterationCount of [1.5, Number.NaN]) {
      const parsed = parseDecision({
        ...validGate2Approved(),
        audit: { ...validAuditBase, iterationCount },
      });
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
          { code: 'invalid_value', pointer: '/audit/iterationCount' },
        ]);
      }
    }

    const badRole = parseDecision({
      ...validGate2Approved(),
      audit: { ...validAuditBase, role: 'script-auditor' },
    });
    expect(badRole.ok).toBe(false);
    if (!badRole.ok) {
      expect(badRole.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/audit/role' },
      ]);
    }

    const badFindings = parseDecision({
      ...validGate2Approved(),
      audit: {
        ...validAuditBase,
        unresolvedFindings: { P0: -1, P1: 0.5, minor: 0 },
      },
    });
    expect(badFindings.ok).toBe(false);
    if (!badFindings.ok) {
      expect(badFindings.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/audit/unresolvedFindings/P0' },
        { code: 'invalid_value', pointer: '/audit/unresolvedFindings/P1' },
      ]);
      expect(badFindings.problems[0]?.message).toBe('0 以上の整数である必要があります');
    }

    const badAuditHash = parseDecision({
      ...validGate2Approved(),
      audit: {
        ...validAuditBase,
        inputHashes: { 'qa/features/a.yaml': 'not-a-hash' },
      },
    });
    expect(badAuditHash).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/audit/inputHashes/qa~1features~1a.yaml',
          message: 'SHA-256（小文字16進64桁）が必要です',
        },
      ],
    });
  });

  test('normalizes empty questions, defeaters, and incompleteness arrays to omitted and validates ref kinds', () => {
    const parsedEmpty = parseDecision({
      ...validGate2Approved(),
      questions: [],
      defeaters: [],
      incompleteness: [],
    });
    expect(parsedEmpty.ok).toBe(true);
    if (parsedEmpty.ok) {
      expect(Object.hasOwn(parsedEmpty.value, 'questions')).toBe(false);
      expect(Object.hasOwn(parsedEmpty.value, 'defeaters')).toBe(false);
      expect(Object.hasOwn(parsedEmpty.value, 'incompleteness')).toBe(false);
    }

    const wrongKinds = parseDecision({
      ...validGate2Approved(),
      questions: ['DEF-1'],
      defeaters: ['INC-1'],
      incompleteness: ['Q-1'],
    });
    expect(wrongKinds).toEqual({
      ok: false,
      problems: [
        {
          code: 'traceability_bypass',
          pointer: '/questions/0',
          message: 'Q- で始まる識別子が必要です',
        },
        {
          code: 'traceability_bypass',
          pointer: '/defeaters/0',
          message: 'DEF- で始まる識別子が必要です',
        },
        {
          code: 'traceability_bypass',
          pointer: '/incompleteness/0',
          message: 'INC- で始まる識別子が必要です',
        },
      ],
    });

    const badElements = parseDecision({
      ...validGate2Approved(),
      questions: [''],
      defeaters: [42],
      incompleteness: 'INC-1',
    });
    expect(badElements).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/questions/0',
          message: '空でない文字列である必要があります',
        },
        {
          code: 'invalid_value',
          pointer: '/defeaters/0',
          message: '空でない文字列である必要があります',
        },
        {
          code: 'invalid_value',
          pointer: '/incompleteness',
          message: '配列である必要があります',
        },
      ],
    });
  });

  test('enforces required scalar reference priority on feature and rejects unknown keys', () => {
    const missingFeature: Record<string, unknown> = { ...validGate2Approved() };
    delete missingFeature.feature;
    const parsedMissing = parseDecision(missingFeature);
    expect(parsedMissing.ok).toBe(false);
    if (!parsedMissing.ok) {
      expect(parsedMissing.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'traceability_bypass', pointer: '/feature' },
      ]);
    }

    const wrongFeature = parseDecision({ ...validGate2Approved(), feature: 'SPEC-1' });
    expect(wrongFeature.ok).toBe(false);
    if (!wrongFeature.ok) {
      expect(wrongFeature.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'traceability_bypass', pointer: '/feature' },
      ]);
    }

    const nonStringFeature = parseDecision({ ...validGate2Approved(), feature: 7 });
    expect(nonStringFeature.ok).toBe(false);
    if (!nonStringFeature.ok) {
      expect(nonStringFeature.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/feature' },
      ]);
    }

    const unknownKey = parseDecision({ ...validGate2Approved(), extraField: true });
    expect(unknownKey.ok).toBe(false);
    if (!unknownKey.ok) {
      expect(unknownKey.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'unknown_key', pointer: '/extraField' },
      ]);
    }

    const missingIdAndHashes: Record<string, unknown> = { ...validGate2Approved() };
    delete missingIdAndHashes.id;
    delete missingIdAndHashes.inputHashes;
    const parsedMissingBoth = parseDecision(missingIdAndHashes);
    expect(parsedMissingBoth.ok).toBe(false);
    if (!parsedMissingBoth.ok) {
      expect(parsedMissingBoth.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/inputHashes' },
        { code: 'invalid_value', pointer: '/id' },
      ]);
    }

    let hashReads = 0;
    const flippingHashes = {
      get 'qa/features/a.yaml'() {
        hashReads += 1;
        return hashReads === 1 ? 'a'.repeat(64) : 'not-a-hash';
      },
    };
    const parsedFlipping = parseDecision({
      ...validGate2Approved(),
      inputHashes: flippingHashes,
    });
    expect(parsedFlipping.ok).toBe(true);
    if (parsedFlipping.ok) {
      expect(parsedFlipping.value.inputHashes).toEqual({
        'qa/features/a.yaml': 'a'.repeat(64),
      });
    }

    const nullProtoArrayHashes = parseDecision({
      ...validGate2Approved(),
      inputHashes: Object.setPrototypeOf([], null),
    });
    expect(nullProtoArrayHashes).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/inputHashes',
          message: 'オブジェクトである必要があります',
        },
      ],
    });
  });
});
