import { describe, expect, test } from 'vitest';
import {
  computeRiskLevel,
  evaluateRisk,
  isRiskLevelBelowComputed,
  isRiskScore,
  RISK_LEVELS,
  RISK_SCORES,
  type RiskLevel,
  type RiskScore,
} from '../src/index.ts';

// Issue #6 の規定表から独立に書き起こした 5×5 の算出結果。
const EXPECTED_COMPUTED_LEVEL: Readonly<Record<RiskScore, Readonly<Record<RiskScore, RiskLevel>>>> =
  {
    1: { 1: 'Low', 2: 'Low', 3: 'Low', 4: 'Low', 5: 'Low' },
    2: { 1: 'Low', 2: 'Low', 3: 'Medium', 4: 'Medium', 5: 'Medium' },
    3: { 1: 'Low', 2: 'Medium', 3: 'Medium', 4: 'High', 5: 'High' },
    4: { 1: 'Low', 2: 'Medium', 3: 'High', 4: 'High', 5: 'High' },
    5: { 1: 'Low', 2: 'High', 3: 'High', 4: 'High', 5: 'High' },
  };

const RANK: Readonly<Record<RiskLevel, number>> = { Low: 0, Medium: 1, High: 2 };

describe('risk scoring and Asymmetric Risk Safeguard', () => {
  test('exports canonical risk levels and scores', () => {
    expect(RISK_LEVELS).toEqual(['Low', 'Medium', 'High']);
    expect(RISK_SCORES).toEqual([1, 2, 3, 4, 5]);
  });

  test('validates risk scores strictly for integers 1..5', () => {
    for (const valid of [1, 2, 3, 4, 5]) {
      expect(isRiskScore(valid)).toBe(true);
    }
    for (const invalid of [
      0,
      6,
      -1,
      1.5,
      4.999,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '1',
      '5',
      null,
      undefined,
      true,
      {},
      [],
    ]) {
      expect(isRiskScore(invalid)).toBe(false);
    }
  });

  test('evaluates all 100 combinations of impact x probability x declaredLevel', () => {
    const declaredOptions: readonly (RiskLevel | undefined)[] = [undefined, 'Low', 'Medium', 'High'];
    let count = 0;
    let accepted = 0;
    let rejected = 0;

    for (const impact of RISK_SCORES) {
      for (const probability of RISK_SCORES) {
        const expectedLevel = EXPECTED_COMPUTED_LEVEL[impact][probability];
        const expectedSafeguarded = impact === 5 && probability >= 2;
        expect(computeRiskLevel(impact, probability)).toBe(expectedLevel);

        for (const declared of declaredOptions) {
          count += 1;
          const result = evaluateRisk(impact, probability, declared);
          const shouldReject = declared !== undefined && RANK[declared] < RANK[expectedLevel];

          if (shouldReject) {
            rejected += 1;
            expect(result).toEqual({
              ok: false,
              computedLevel: expectedLevel,
              declaredLevel: declared,
            });
          } else {
            accepted += 1;
            expect(result).toEqual({
              ok: true,
              value: {
                score: impact * probability,
                computedLevel: expectedLevel,
                effectiveLevel: declared ?? expectedLevel,
                safeguarded: expectedSafeguarded,
              },
            });
          }
        }
      }
    }

    expect(count).toBe(100);
    // Low 10組×0拒否 + Medium 6組×1拒否 + High 9組×2拒否 = 24拒否, 76受理
    expect(rejected).toBe(24);
    expect(accepted).toBe(76);
  });

  test('enforces Asymmetric Risk Safeguard and score boundaries', () => {
    expect(evaluateRisk(5, 1)).toEqual({
      ok: true,
      value: { score: 5, computedLevel: 'Low', effectiveLevel: 'Low', safeguarded: false },
    });
    expect(evaluateRisk(5, 2)).toEqual({
      ok: true,
      value: { score: 10, computedLevel: 'High', effectiveLevel: 'High', safeguarded: true },
    });
    expect(evaluateRisk(5, 2, 'Medium')).toEqual({
      ok: false,
      computedLevel: 'High',
      declaredLevel: 'Medium',
    });
    expect(evaluateRisk(3, 4)).toEqual({
      ok: true,
      value: { score: 12, computedLevel: 'High', effectiveLevel: 'High', safeguarded: false },
    });
    expect(evaluateRisk(2, 3)).toEqual({
      ok: true,
      value: { score: 6, computedLevel: 'Medium', effectiveLevel: 'Medium', safeguarded: false },
    });
    expect(evaluateRisk(1, 5)).toEqual({
      ok: true,
      value: { score: 5, computedLevel: 'Low', effectiveLevel: 'Low', safeguarded: false },
    });
  });

  test('checks all 9 pairs for isRiskLevelBelowComputed', () => {
    const pairs: [RiskLevel, RiskLevel, boolean][] = [
      ['Low', 'Low', false],
      ['Low', 'Medium', false],
      ['Low', 'High', false],
      ['Medium', 'Low', true],
      ['Medium', 'Medium', false],
      ['Medium', 'High', false],
      ['High', 'Low', true],
      ['High', 'Medium', true],
      ['High', 'High', false],
    ];
    expect(pairs).toHaveLength(9);
    for (const [computed, declared, expected] of pairs) {
      expect(isRiskLevelBelowComputed(computed, declared)).toBe(expected);
    }
  });
});
