import { describe, expect, test } from 'vitest';
import {
  allowsCombinedApproval,
  checkTailoringConstraints,
  DESIGN_MODES,
  evaluateRisk,
  GATE_KINDS,
  requirementsNeedingDefeaters,
  requiresAudit,
  requiresProof,
  RISK_LEVELS,
  TAILORING_PROFILES,
  type DesignMode,
  type GateKind,
  type RequirementRisk,
  type RiskLevel,
  type TailoringProfile,
  type TailoringViolation,
} from '../src/index.ts';

const MODE_SUBSETS: readonly (readonly DesignMode[])[] = [
  [],
  ['formal-z3-mr'],
  ['structured-model'],
  ['exploratory-sbtm'],
  ['formal-z3-mr', 'structured-model'],
  ['formal-z3-mr', 'exploratory-sbtm'],
  ['structured-model', 'exploratory-sbtm'],
  ['formal-z3-mr', 'structured-model', 'exploratory-sbtm'],
];

function expectedGovernance(
  tailoring: TailoringProfile,
  modes: readonly DesignMode[],
  maxRisk: RiskLevel,
  gate: GateKind,
): {
  combined: boolean;
  proof: boolean;
  audit: boolean;
  defeaters: readonly string[];
} {
  const hasFormal = modes.includes('formal-z3-mr');
  const combined = tailoring !== 'formal-critical' && maxRisk === 'Low';
  const proof = gate !== 'gate1' && (tailoring === 'formal-critical' || hasFormal);
  const audit =
    gate === 'gate1'
      ? tailoring === 'formal-critical'
      : tailoring === 'formal-critical' ||
        tailoring === 'standard-e2e' ||
        (tailoring === 'exploratory-first' && maxRisk !== 'Low');
  const defeaters = gate !== 'gate1' && maxRisk === 'High' ? ['REQ-main'] : [];
  return { combined, proof, audit, defeaters };
}

function expectedTailoringViolations(
  tailoring: TailoringProfile,
  modes: readonly DesignMode[],
  maxRisk: RiskLevel,
): readonly TailoringViolation[] {
  if (tailoring === 'formal-critical') {
    return modes.includes('formal-z3-mr') ? [] : ['required_design_mode_missing'];
  }
  if (tailoring === 'standard-e2e') {
    return modes.length > 0 ? [] : ['required_design_mode_missing'];
  }
  if (tailoring === 'exploratory-first') {
    return modes.includes('exploratory-sbtm') ? [] : ['required_design_mode_missing'];
  }
  return maxRisk === 'High' ? ['light_brief_with_high_risk'] : [];
}

describe('4-axis independent governance and Tailoring constraints', () => {
  test('exports canonical tailoring, design mode, and gate lists', () => {
    expect(TAILORING_PROFILES).toEqual([
      'formal-critical',
      'standard-e2e',
      'exploratory-first',
      'light-brief',
    ]);
    expect(DESIGN_MODES).toEqual(['formal-z3-mr', 'structured-model', 'exploratory-sbtm']);
    expect(GATE_KINDS).toEqual(['gate1', 'gate2', 'gate1+2']);
  });

  test('verifies all 96 combinations x 3 gates (288 cases) across all 4 axes for both Array and Set', () => {
    let baseCombinations = 0;
    let totalGateCases = 0;

    for (const tailoring of TAILORING_PROFILES) {
      for (const modes of MODE_SUBSETS) {
        for (const maxRisk of RISK_LEVELS) {
          baseCombinations += 1;
          const requirements: readonly RequirementRisk[] = [{ id: 'REQ-main', level: maxRisk }];
          const modeInputs: readonly (readonly DesignMode[] | ReadonlySet<DesignMode>)[] = [
            modes,
            new Set(modes),
          ];

          for (const gate of GATE_KINDS) {
            totalGateCases += 1;
            const expected = expectedGovernance(tailoring, modes, maxRisk, gate);
            for (const designModes of modeInputs) {
              const input = { tailoring, designModes, requirements, gate };
              expect(allowsCombinedApproval(input)).toBe(expected.combined);
              expect(requiresProof(input)).toBe(expected.proof);
              expect(requiresAudit(input)).toBe(expected.audit);
              expect(requirementsNeedingDefeaters(input)).toEqual(expected.defeaters);
            }
          }
        }
      }
    }

    expect(baseCombinations).toBe(96);
    expect(totalGateCases).toBe(288);
  });

  test('verifies all 96 combinations for checkTailoringConstraints for both Array and Set', () => {
    let count = 0;
    let validCount = 0;
    let missingModeCount = 0;
    let lightBriefHighCount = 0;

    for (const tailoring of TAILORING_PROFILES) {
      for (const modes of MODE_SUBSETS) {
        for (const maxRisk of RISK_LEVELS) {
          count += 1;
          const requirements: readonly RequirementRisk[] = [{ id: 'REQ-main', level: maxRisk }];
          const expected = expectedTailoringViolations(tailoring, modes, maxRisk);

          if (expected.length === 0) validCount += 1;
          if (expected.includes('required_design_mode_missing')) missingModeCount += 1;
          if (expected.includes('light_brief_with_high_risk')) lightBriefHighCount += 1;

          expect(checkTailoringConstraints({ tailoring, designModes: modes, requirements })).toEqual(
            expected,
          );
          expect(
            checkTailoringConstraints({ tailoring, designModes: new Set(modes), requirements }),
          ).toEqual(expected);
        }
      }
    }

    expect(count).toBe(96);
    expect(validCount).toBe(61);
    expect(missingModeCount).toBe(27);
    expect(lightBriefHighCount).toBe(8);
  });

  test('handles mixed risk requirements and multiple High requirements', () => {
    const lowAndMedium: readonly RequirementRisk[] = [
      { id: 'REQ-low', level: 'Low' },
      { id: 'REQ-med', level: 'Medium' },
    ];
    const mediumThenLow: readonly RequirementRisk[] = [
      { id: 'REQ-med', level: 'Medium' },
      { id: 'REQ-low', level: 'Low' },
    ];
    const multiHigh: readonly RequirementRisk[] = [
      { id: 'REQ-h1', level: 'High' },
      { id: 'REQ-low', level: 'Low' },
      { id: 'REQ-med', level: 'Medium' },
      { id: 'REQ-h2', level: 'High' },
    ];
    const allLow: readonly RequirementRisk[] = [
      { id: 'REQ-l1', level: 'Low' },
      { id: 'REQ-l2', level: 'Low' },
    ];

    expect(allowsCombinedApproval({ tailoring: 'light-brief', requirements: allLow })).toBe(true);
    expect(allowsCombinedApproval({ tailoring: 'light-brief', requirements: lowAndMedium })).toBe(
      false,
    );
    expect(allowsCombinedApproval({ tailoring: 'light-brief', requirements: mediumThenLow })).toBe(
      false,
    );
    expect(allowsCombinedApproval({ tailoring: 'standard-e2e', requirements: multiHigh })).toBe(
      false,
    );

    expect(
      requiresAudit({
        tailoring: 'exploratory-first',
        requirements: lowAndMedium,
        gate: 'gate2',
      }),
    ).toBe(true);
    expect(
      requiresAudit({
        tailoring: 'exploratory-first',
        requirements: allLow,
        gate: 'gate2',
      }),
    ).toBe(false);
    expect(
      requiresAudit({
        tailoring: 'exploratory-first',
        requirements: multiHigh,
        gate: 'gate1',
      }),
    ).toBe(false);

    expect(requirementsNeedingDefeaters({ requirements: multiHigh, gate: 'gate2' })).toEqual([
      'REQ-h1',
      'REQ-h2',
    ]);
    expect(requirementsNeedingDefeaters({ requirements: multiHigh, gate: 'gate1+2' })).toEqual([
      'REQ-h1',
      'REQ-h2',
    ]);
    expect(requirementsNeedingDefeaters({ requirements: multiHigh, gate: 'gate1' })).toEqual([]);
    expect(requirementsNeedingDefeaters({ requirements: lowAndMedium, gate: 'gate2' })).toEqual([]);
  });

  test('never allows combined approval for empty requirements', () => {
    for (const tailoring of TAILORING_PROFILES) {
      expect(allowsCombinedApproval({ tailoring, requirements: [] })).toBe(false);
    }
    expect(
      requiresAudit({ tailoring: 'exploratory-first', requirements: [], gate: 'gate2' }),
    ).toBe(false);
    expect(requirementsNeedingDefeaters({ requirements: [], gate: 'gate2' })).toEqual([]);
    expect(
      checkTailoringConstraints({ tailoring: 'light-brief', designModes: [], requirements: [] }),
    ).toEqual([]);
  });

  test.each([undefined, 'Medium', 'High'] as const)(
    'blocks combined approval for 5 x 1 with declared level %s and rejects light-brief only for High',
    (declared) => {
      const evaluated = evaluateRisk(5, 1, declared);
      expect(evaluated.ok).toBe(true);
      if (!evaluated.ok) return;

      const requirements = [{ id: 'REQ-pay', level: evaluated.value.effectiveLevel }];
      for (const tailoring of TAILORING_PROFILES) {
        expect(allowsCombinedApproval({ tailoring, requirements })).toBe(false);
      }
      expect(checkTailoringConstraints({ tailoring: 'light-brief', designModes: [], requirements }))
        .toEqual(declared === 'High' ? ['light_brief_with_high_risk'] : []);
    },
  );

  test('rejects light-brief when a Low requirement is promoted to High while 4 axes remain independent', () => {
    const evaluated = evaluateRisk(1, 1, 'High');
    expect(evaluated).toEqual({
      ok: true,
      value: { score: 1, computedLevel: 'Low', effectiveLevel: 'High', safeguarded: false },
    });
    if (!evaluated.ok) return;

    const requirements: readonly RequirementRisk[] = [
      { id: 'REQ-promoted', level: evaluated.value.effectiveLevel },
    ];
    expect(
      checkTailoringConstraints({
        tailoring: 'light-brief',
        designModes: [],
        requirements,
      }),
    ).toEqual(['light_brief_with_high_risk']);

    expect(allowsCombinedApproval({ tailoring: 'light-brief', requirements })).toBe(false);
    expect(requiresProof({ tailoring: 'light-brief', designModes: [], gate: 'gate2' })).toBe(false);
    expect(
      requiresProof({ tailoring: 'light-brief', designModes: ['formal-z3-mr'], gate: 'gate2' }),
    ).toBe(true);
    expect(requiresAudit({ tailoring: 'light-brief', requirements, gate: 'gate2' })).toBe(false);
    expect(requirementsNeedingDefeaters({ requirements, gate: 'gate2' })).toEqual([
      'REQ-promoted',
    ]);
  });

  test('ignores overridden array/Set methods and supports custom ReadonlySet implementations', () => {
    const tamperedModesArray = Object.assign(['formal-z3-mr' as const], {
      has: () => false,
      includes: () => false,
      size: 0,
    });
    expect(
      requiresProof({
        tailoring: 'standard-e2e',
        designModes: tamperedModesArray,
        gate: 'gate2',
      }),
    ).toBe(true);
    expect(
      checkTailoringConstraints({
        tailoring: 'formal-critical',
        designModes: tamperedModesArray,
        requirements: [{ id: 'REQ-1', level: 'Low' }],
      }),
    ).toEqual([]);
    expect(
      checkTailoringConstraints({
        tailoring: 'standard-e2e',
        designModes: tamperedModesArray,
        requirements: [{ id: 'REQ-1', level: 'Low' }],
      }),
    ).toEqual([]);

    const tamperedModesSet = Object.assign(new Set<DesignMode>(['formal-z3-mr']), {
      has: () => false,
    });
    Object.defineProperty(tamperedModesSet, 'size', { value: 0 });
    expect(
      requiresProof({
        tailoring: 'standard-e2e',
        designModes: tamperedModesSet,
        gate: 'gate2',
      }),
    ).toBe(true);
    expect(
      checkTailoringConstraints({
        tailoring: 'standard-e2e',
        designModes: tamperedModesSet,
        requirements: [{ id: 'REQ-1', level: 'Low' }],
      }),
    ).toEqual([]);

    const makeReadonlySet = (items: readonly DesignMode[]): ReadonlySet<DesignMode> => ({
      size: items.length,
      has: (value) => items.includes(value),
      forEach: (cb) => items.forEach((v) => cb(v, v, makeReadonlySet(items))),
      entries: () => new Set(items).entries(),
      keys: () => new Set(items).keys(),
      values: () => new Set(items).values(),
      [Symbol.iterator]: () => new Set(items)[Symbol.iterator](),
    });
    expect(
      requiresProof({
        tailoring: 'standard-e2e',
        designModes: makeReadonlySet(['formal-z3-mr']),
        gate: 'gate2',
      }),
    ).toBe(true);
    expect(
      requiresProof({
        tailoring: 'standard-e2e',
        designModes: makeReadonlySet([]),
        gate: 'gate2',
      }),
    ).toBe(false);
    expect(
      checkTailoringConstraints({
        tailoring: 'standard-e2e',
        designModes: makeReadonlySet(['structured-model']),
        requirements: [{ id: 'REQ-1', level: 'Low' }],
      }),
    ).toEqual([]);
    expect(
      checkTailoringConstraints({
        tailoring: 'standard-e2e',
        designModes: makeReadonlySet([]),
        requirements: [{ id: 'REQ-1', level: 'Low' }],
      }),
    ).toEqual(['required_design_mode_missing']);

    const tamperedRequirements: readonly RequirementRisk[] = Object.assign(
      [{ id: 'REQ-high', level: 'High' as const }],
      {
        every: () => true,
        some: () => false,
        filter: () => [],
        map: () => [],
        [Symbol.iterator]: function* () {},
      },
    );
    expect(
      allowsCombinedApproval({ tailoring: 'light-brief', requirements: tamperedRequirements }),
    ).toBe(false);
    expect(
      requiresAudit({
        tailoring: 'exploratory-first',
        requirements: tamperedRequirements,
        gate: 'gate2',
      }),
    ).toBe(true);
    expect(
      requirementsNeedingDefeaters({ requirements: tamperedRequirements, gate: 'gate2' }),
    ).toEqual(['REQ-high']);
    expect(
      checkTailoringConstraints({
        tailoring: 'light-brief',
        designModes: [],
        requirements: tamperedRequirements,
      }),
    ).toEqual(['light_brief_with_high_risk']);

    let levelReads = 0;
    const flippingLevelReq: RequirementRisk = {
      id: 'REQ-flip',
      get level(): RiskLevel {
        levelReads += 1;
        return levelReads === 1 ? 'Medium' : 'High';
      },
    };
    expect(
      requiresAudit({
        tailoring: 'exploratory-first',
        requirements: [flippingLevelReq],
        gate: 'gate2',
      }),
    ).toBe(true);
    expect(levelReads).toBe(1);

    let tailoringReads = 0;
    const flippingTailoringInput = {
      get tailoring(): TailoringProfile {
        tailoringReads += 1;
        return tailoringReads === 1 ? 'standard-e2e' : 'light-brief';
      },
      requirements: [{ id: 'REQ-low', level: 'Low' as const }],
      gate: 'gate2' as const,
    };
    expect(requiresAudit(flippingTailoringInput)).toBe(true);
    expect(tailoringReads).toBe(1);
  });
});
