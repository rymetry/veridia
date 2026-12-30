import { describe, expect, test } from 'vitest';
import {
  canTransitionDefect,
  DEFECT_PRIORITIES,
  DEFECT_SEVERITIES,
  DEFECT_STATES,
  DEFECT_TRANSITIONS,
  isOdcSource,
  isOdcTrigger,
  ODC_SOURCES,
  ODC_TRIGGERS,
  type DefectState,
  type OdcClassification,
} from '../src/index.ts';

// Issue #6 の許可遷移表から独立に書き起こした 18 遷移。
const ALLOWED_EDGES = new Set<string>([
  'new->triaged',
  'new->confirmed',
  'new->rejected',
  'triaged->confirmed',
  'triaged->in_progress',
  'triaged->rejected',
  'confirmed->in_progress',
  'confirmed->rejected',
  'in_progress->fixed',
  'in_progress->rejected',
  'fixed->ready_for_retest',
  'fixed->in_progress',
  'ready_for_retest->verified',
  'ready_for_retest->in_progress',
  'verified->closed',
  'verified->in_progress',
  'closed->triaged',
  'rejected->triaged',
]);

describe('9-state defect lifecycle', () => {
  test('exports canonical states, severities, priorities, and transitions', () => {
    expect(DEFECT_STATES).toEqual([
      'new',
      'triaged',
      'confirmed',
      'in_progress',
      'fixed',
      'ready_for_retest',
      'verified',
      'closed',
      'rejected',
    ]);
    expect(DEFECT_SEVERITIES).toEqual(['critical', 'major', 'minor', 'trivial']);
    expect(DEFECT_PRIORITIES).toEqual(['P0', 'P1', 'P2', 'P3']);
    expect(Object.keys(DEFECT_TRANSITIONS)).toEqual([...DEFECT_STATES]);
  });

  test('verifies all 81 state pairs: 18 allowed and 63 forbidden', () => {
    expect(DEFECT_STATES).toHaveLength(9);
    expect(ALLOWED_EDGES.size).toBe(18);

    let total = 0;
    let allowed = 0;
    let forbidden = 0;

    for (const from of DEFECT_STATES) {
      for (const to of DEFECT_STATES) {
        total += 1;
        const expected = ALLOWED_EDGES.has(`${from}->${to}`);
        if (expected) {
          allowed += 1;
        } else {
          forbidden += 1;
        }
        expect(canTransitionDefect(from, to)).toBe(expected);
      }
    }

    expect(total).toBe(81);
    expect(allowed).toBe(18);
    expect(forbidden).toBe(63);
  });

  test('forbids self-transitions and direct skips while allowing reopen and rejection recovery', () => {
    for (const state of DEFECT_STATES) {
      expect(canTransitionDefect(state, state)).toBe(false);
    }
    expect(canTransitionDefect('closed', 'triaged')).toBe(true);
    expect(canTransitionDefect('rejected', 'triaged')).toBe(true);

    const skipped: readonly (readonly [DefectState, DefectState])[] = [
      ['new', 'closed'],
      ['new', 'in_progress'],
      ['fixed', 'verified'],
      ['ready_for_retest', 'closed'],
      ['closed', 'in_progress'],
      ['rejected', 'confirmed'],
    ];
    for (const [from, to] of skipped) {
      expect(canTransitionDefect(from, to)).toBe(false);
    }
  });
});

describe('ODC Source x Trigger classification', () => {
  const expectedSources = [
    'requirements_spec',
    'design_architecture',
    'logic_algorithm',
    'data_state',
    'interface_integration',
    'concurrency_timing',
    'config_environment',
    'regression_fix',
  ] as const;

  const expectedTriggers = [
    'boundary_condition',
    'combinatorial_interaction',
    'sequencing_state_transition',
    'error_recovery_exception',
    'concurrency_load',
    'configuration_variation',
    'exploratory_user_scenario',
    'production_escape',
  ] as const;

  test('verifies all 64 Source x Trigger pairs and rejects swapped axes', () => {
    expect(ODC_SOURCES).toEqual(expectedSources);
    expect(ODC_TRIGGERS).toEqual(expectedTriggers);

    let pairCount = 0;
    for (const source of expectedSources) {
      for (const trigger of expectedTriggers) {
        pairCount += 1;
        const odc: OdcClassification = { source, trigger };
        expect(isOdcSource(odc.source)).toBe(true);
        expect(isOdcTrigger(odc.trigger)).toBe(true);
        expect(isOdcSource(odc.trigger)).toBe(false);
        expect(isOdcTrigger(odc.source)).toBe(false);
      }
    }
    expect(pairCount).toBe(64);
  });

  test.each(['', 'unknown', 'REQUIREMENTS_SPEC', 'BOUNDARY_CONDITION', null, undefined, 0, {}])(
    'rejects unknown or non-string ODC value: %j',
    (value) => {
      expect(isOdcSource(value)).toBe(false);
      expect(isOdcTrigger(value)).toBe(false);
    },
  );
});
