import { describe, expect, test } from 'vitest';
import {
  AUDIT_ROLE,
  DECISION_OUTCOMES,
  GATE_KINDS,
  parseDecision,
  SCHEMA_VERSION,
  type DecisionRecord,
  type GateKind,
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
              expect(parsed.ok).toBe(false);
              if (!parsed.ok) {
                expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
                  { code: 'traceability_bypass', pointer: '/prerequisiteDecisionId' },
                ]);
              }
            }
          } else if (gate === 'gate2' && outcome === 'rejected') {
            accepted += 1;
            expect(parsed).toEqual({ ok: true, value: input });
          } else if (!hasPrerequisite) {
            accepted += 1;
            expect(parsed).toEqual({ ok: true, value: input });
          } else {
            rejected += 1;
            expect(parsed.ok).toBe(false);
            if (!parsed.ok) {
              expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
                { code: 'invalid_value', pointer: '/prerequisiteDecisionId' },
              ]);
            }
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

  test('enforces prerequisiteDecisionId reference priority on approved gate2', () => {
    const cases: readonly [string, unknown, 'traceability_bypass' | 'invalid_value'][] = [
      ['empty string', '', 'traceability_bypass'],
      ['number', 123, 'invalid_value'],
      ['null', null, 'invalid_value'],
      ['wrong prefix GATE2-*', 'GATE2-billing-coupon', 'traceability_bypass'],
      ['wrong prefix GATE12-*', 'GATE12-billing-coupon', 'traceability_bypass'],
      ['empty body GATE1-', 'GATE1-', 'traceability_bypass'],
    ];
    for (const [, value, expectedCode] of cases) {
      const parsed = parseDecision({
        ...validGate2Approved(),
        prerequisiteDecisionId: value,
      });
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
          { code: expectedCode, pointer: '/prerequisiteDecisionId' },
        ]);
      }
    }
  });

  test('enforces optional scalar reference priority on rejected gate2 prerequisiteDecisionId', () => {
    const baseRejected = {
      ...validGate2Approved(),
      outcome: 'rejected' as const,
    };

    const cases: readonly [string, unknown, 'traceability_bypass' | 'invalid_value'][] = [
      ['empty string', '', 'invalid_value'],
      ['number', 123, 'invalid_value'],
      ['null', null, 'invalid_value'],
      ['wrong prefix GATE2-*', 'GATE2-billing-coupon', 'traceability_bypass'],
      ['wrong prefix FEAT-*', 'FEAT-billing-coupon', 'traceability_bypass'],
    ];
    for (const [, value, expectedCode] of cases) {
      const parsed = parseDecision({
        ...baseRejected,
        prerequisiteDecisionId: value,
      });
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
          { code: expectedCode, pointer: '/prerequisiteDecisionId' },
        ]);
      }
    }

    expect(
      parseDecision({ ...baseRejected, prerequisiteDecisionId: 'GATE1-billing-coupon' }).ok,
    ).toBe(true);
  });

  test.each([
    ['gate1 with GATE2-* id', 'gate1', 'GATE2-x'],
    ['gate1 with GATE12-* id', 'gate1', 'GATE12-x'],
    ['gate2 with GATE1-* id', 'gate2', 'GATE1-x'],
    ['gate1+2 with GATE1-* id', 'gate1+2', 'GATE1-x'],
    ['gate1+2 with GATE2-* id', 'gate1+2', 'GATE2-x'],
    ['gate2 with empty body GATE2-', 'gate2', 'GATE2-'],
  ] as const)('rejects id prefix mismatch with gate: %s', (_, gate, id) => {
    const input: Record<string, unknown> = {
      ...validGate2Approved(),
      gate,
      id,
    };
    if (gate !== 'gate2') delete input.prerequisiteDecisionId;
    const parsed = parseDecision(input);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/id' },
      ]);
    }
  });

  test('validates id against any gate prefix when gate itself is invalid', () => {
    const validIdBadGate = parseDecision({
      ...validGate2Approved(),
      gate: 'gate3',
      id: 'GATE1-billing-coupon',
    });
    expect(validIdBadGate.ok).toBe(false);
    if (!validIdBadGate.ok) {
      expect(validIdBadGate.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/gate' },
      ]);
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
    }
  });

  test('rejects date-only and timezone-less decidedAt', () => {
    for (const decidedAt of ['2027-01-16', '2027-01-16T10:00:00', '2027-02-29T10:00:00Z']) {
      const parsed = parseDecision({ ...validGate2Approved(), decidedAt });
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
          { code: 'invalid_value', pointer: '/decidedAt' },
        ]);
      }
    }
  });

  test('validates inputHashes: empty, #plan suffix, invalid hex, blank key, non-object', () => {
    expect(parseDecision({ ...validGate2Approved(), inputHashes: {} }).ok).toBe(true);
    expect(
      parseDecision({
        ...validGate2Approved(),
        inputHashes: { 'qa/features/billing-coupon.yaml#plan': VALID_SHA256 },
      }).ok,
    ).toBe(true);

    const uppercaseHex = parseDecision({
      ...validGate2Approved(),
      inputHashes: { 'qa/features/billing-coupon.yaml': VALID_SHA256.toUpperCase() },
    });
    expect(uppercaseHex.ok).toBe(false);
    if (!uppercaseHex.ok) {
      expect(uppercaseHex.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/inputHashes/qa~1features~1billing-coupon.yaml' },
      ]);
    }

    const shortHex = parseDecision({
      ...validGate2Approved(),
      inputHashes: { 'qa/features/billing-coupon.yaml': VALID_SHA256.slice(0, 63) },
    });
    expect(shortHex.ok).toBe(false);
    if (!shortHex.ok) {
      expect(shortHex.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/inputHashes/qa~1features~1billing-coupon.yaml' },
      ]);
    }

    const blankKey = parseDecision({
      ...validGate2Approved(),
      inputHashes: { '   ': VALID_SHA256, '': VALID_SHA256, 'qa/a.yaml': 123 },
    });
    expect(blankKey.ok).toBe(false);
    if (!blankKey.ok) {
      expect(blankKey.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/inputHashes/   ' },
        { code: 'invalid_value', pointer: '/inputHashes/' },
        { code: 'invalid_value', pointer: '/inputHashes/qa~1a.yaml' },
      ]);
    }

    const nonObject = parseDecision({
      ...validGate2Approved(),
      inputHashes: ['not-a-record'],
    });
    expect(nonObject.ok).toBe(false);
    if (!nonObject.ok) {
      expect(nonObject.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/inputHashes' },
      ]);
    }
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
    expect(both.ok).toBe(false);
    if (!both.ok) {
      expect(both.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/baseline' },
      ]);
    }

    const neither = parseDecision({
      ...validGate2Approved(),
      baseline: {},
    });
    expect(neither.ok).toBe(false);
    if (!neither.ok) {
      expect(neither.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/baseline' },
      ]);
    }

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

    for (const iterationCount of [0, 4, -1, 1.5, Number.NaN]) {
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
    }

    const badAuditHash = parseDecision({
      ...validGate2Approved(),
      audit: {
        ...validAuditBase,
        inputHashes: { 'qa/features/a.yaml': 'not-a-hash' },
      },
    });
    expect(badAuditHash.ok).toBe(false);
    if (!badAuditHash.ok) {
      expect(badAuditHash.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/audit/inputHashes/qa~1features~1a.yaml' },
      ]);
    }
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
    expect(wrongKinds.ok).toBe(false);
    if (!wrongKinds.ok) {
      expect(wrongKinds.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'traceability_bypass', pointer: '/questions/0' },
        { code: 'traceability_bypass', pointer: '/defeaters/0' },
        { code: 'traceability_bypass', pointer: '/incompleteness/0' },
      ]);
    }

    const badElements = parseDecision({
      ...validGate2Approved(),
      questions: [''],
      defeaters: [42],
      incompleteness: 'INC-1',
    });
    expect(badElements.ok).toBe(false);
    if (!badElements.ok) {
      expect(badElements.problems.map(({ code, pointer }) => ({ code, pointer }))).toEqual([
        { code: 'invalid_value', pointer: '/questions/0' },
        { code: 'invalid_value', pointer: '/defeaters/0' },
        { code: 'invalid_value', pointer: '/incompleteness' },
      ]);
    }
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
  });
});
