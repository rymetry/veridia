import type {
  FeatureDesign, FeaturePlan, FeatureRequirement, IncompletenessRecord,
} from '@veridia/schema';
import { describe, expect, test } from 'vitest';
import { evaluateGatePlan, type GatePlanInput } from '../src/gate-plan.ts';
import { extractFeatureIds } from '../src/requirement-lifecycle.ts';
import { now, plan, question, waiver } from './gate-fixtures.ts';

const low = plan.requirements[0]!;
const medium: FeatureRequirement = {
  ...low, id: 'SPEC-b',
  risk: { impact: 5, probability: 1, probabilityRationale: '直近の発生なし', effectiveLevel: 'Medium' },
};
const high: FeatureRequirement = {
  ...low, id: 'SPEC-c', risk: { impact: 5, probability: 2, effectiveLevel: 'High' },
};
const input: GatePlanInput = {
  plan, gate: 'gate1', design: { schemaVersion: 1 }, nowMs: now,
  questions: [], incompleteness: [], charters: [],
};
const lightBrief = {
  requirements: [medium.id], reason: '既存の保証あり', deferredScope: '大量注文',
  alternativeVerification: '取引ログの照合',
};
const exploration: FeatureDesign = {
  schemaVersion: 1,
  designModes: [{
    mode: 'exploratory-sbtm', id: 'SES-live', requirements: [low.id], risks: ['RISK-REQ-a'],
  }],
  exploratoryCharters: { 'SES-live': {} },
};

describe('risk and acceptance', () => {
  const other = { ...medium, id: 'SPEC-d' };
  const both = {
    ...plan, lightBrief: { ...lightBrief, requirements: [medium.id, other.id] }, requirements: [medium, low, other],
  };
  const covered = { ...waiver, requirements: [other.id, medium.id] };
  const missing = { code: 'light_brief_waiver_missing', id: medium.id };
  const allMissing = [missing, { ...missing, id: other.id }];

  test('never lets extra request fields suppress required evidence', () => {
    const request = { ...input, plan: both, hashes: {} };
    expect(evaluateGatePlan(request).issues).toStrictEqual(allMissing);
    const injected = { ...request, incompleteness: [covered], decidedAt: '2026-03-02T00:00:00Z' };
    expect(evaluateGatePlan(injected).issues).toStrictEqual([]);
    const external = { mode: 'exploratory-sbtm', externalCharter: 'SES-out' } as const;
    const altered = { ...input, gate: 'gate2' as const, design: { ...exploration, designModes: [external],
      exploratoryCharters: undefined }, hashes: {} };
    expect(evaluateGatePlan(altered).issues).toStrictEqual([{ code: 'undefined_reference', id: 'SES-out' }]);
  });

  test('keeps Low light briefs optional and flags missing sources without blocking approval', () => {
    expect(evaluateGatePlan({
      ...input, gate: 'gate1+2', plan: { ...plan, requirements: [{ ...low, source: undefined }] },
    })).toEqual({
      issues: [], warnings: [{ code: 'source_incomplete', id: low.id }], formalTargets: [],
      combinedAllowed: true, auditRequired: false, proofRequired: false, defeaterRequirements: [],
    });
  });

  test('requires the probability basis even without an open question or a light brief', () => {
    const minor: FeatureRequirement = { ...low, risk: { impact: 4, probability: 1, effectiveLevel: 'Low' } };
    expect(evaluateGatePlan({ ...input, plan: { ...plan, requirements: [minor] } }).issues).toEqual([]);
    const ungrounded: FeaturePlan = {
      ...plan, tailoring: 'standard-e2e',
      requirements: [{ ...medium, risk: { impact: 5, probability: 1, effectiveLevel: 'Medium' } }],
    };
    const basis = { code: 'probability_rationale_missing', id: medium.id };
    expect(evaluateGatePlan({ ...input, plan: ungrounded }).issues).toEqual([basis]);
    expect(evaluateGatePlan({
      ...input, plan: ungrounded, questions: [{ ...question, status: 'open' }],
    }).issues).toEqual([{ code: 'open_question', id: question.id }, basis]);
  });

  test('applies the Medium rule to raised risks, without extending the impact 5 rule', () => {
    const raised: FeatureRequirement = {
      ...low, risk: { ...low.risk, level: 'Medium', effectiveLevel: 'Medium' },
    };
    const promoted = { ...plan, requirements: [raised] };
    expect(evaluateGatePlan({ ...input, plan: promoted }).issues).toEqual([
      { code: 'light_brief_missing', id: plan.featureId },
    ]);
    expect(evaluateGatePlan({
      ...input, gate: 'gate1+2',
      plan: { ...promoted, lightBrief: { ...lightBrief, requirements: [low.id] } },
    }).issues).toEqual([{ code: 'combined_not_allowed', id: plan.featureId }]);
  });

  test('rejects manual downgrades and High light briefs even in a mixed plan', () => {
    const lowered: FeatureRequirement = { ...high, risk: { ...high.risk, level: 'Low' } };
    expect(evaluateGatePlan({
      ...input, plan: { ...plan, requirements: [medium, lowered] },
    }).issues).toEqual([
      { code: 'risk_level_below_computed', id: high.id },
      { code: 'light_brief_with_high_risk', id: plan.featureId },
    ]);
  });

  test('requires explicit coverage of each impact 5 requirement, allowing several waivers', () => {
    const assess = (...incompleteness: IncompletenessRecord[]) =>
      evaluateGatePlan({ ...input, plan: both, incompleteness }).issues;
    const partial = { ...waiver, requirements: [other.id] };
    expect(assess()).toEqual(allMissing);
    expect(assess(waiver)).toEqual(allMissing);
    expect(assess({ ...waiver, requirements: [low.id] })).toEqual(allMissing);
    expect(assess({ ...covered, status: 'proposed' })).toEqual(allMissing);
    expect(assess({ ...covered, status: 'closed' })).toEqual(allMissing);
    expect(assess(partial)).toEqual([missing]);
    expect(assess(partial, { ...waiver, id: 'INC-b', requirements: [medium.id] })).toEqual([]);
    expect(assess(covered)).toEqual([]);
    expect(evaluateGatePlan({
      ...input, gate: 'gate2', plan: both, incompleteness: [{ ...covered, scope: 'design' }],
    }).issues).toEqual(allMissing);
  });

  test('expires approved and proposed entries at the deadline and ignores closed ones', () => {
    const due = { ...covered, revisitAt: '2026-03-01T09:00:00+09:00' };
    const draft = { ...due, id: 'INC-draft', status: 'proposed' } as const;
    const closed = { ...due, id: 'INC-closed', status: 'closed' } as const;
    const assess = (nowMs: number) => evaluateGatePlan({
      ...input, nowMs, plan: both, incompleteness: [due, draft, closed],
    }).issues;
    expect(assess(now - 1)).toEqual([]);
    expect(assess(now)).toEqual([
      { code: 'revisit_at_due', id: due.id }, { code: 'revisit_at_due', id: draft.id },
      ...allMissing,
    ]);
  });
});

describe('independent gate conditions', () => {
  const raised: FeatureRequirement = {
    ...low, id: 'REQ-raised', risk: { ...low.risk, level: 'High', effectiveLevel: 'High' },
  };
  const standard: FeaturePlan = {
    ...plan, tailoring: 'standard-e2e', requirements: [low, medium, high, raised],
  };
  const resolved = {
    id: 'DEF-fixed', requirements: [high.id], doubt: '端数の差',
    resolution: 'resolved_by_spec_update', rationale: '切り捨てと明記した',
  } as const;
  const open = { id: 'DEF-tax', requirements: [low.id, high.id], doubt: '税率差' };
  const optional = { id: 'DEF-extra', requirements: [medium.id], doubt: '表示順' };
  const design = { ...exploration, defeaters: [resolved, open, optional] };
  const accepted: IncompletenessRecord = { ...waiver, scope: 'design', defeaters: [open.id] };
  const missing = { code: 'defeater_missing', id: raised.id };
  const unresolved = { code: 'defeater_unresolved', id: open.id };
  const assessment: GatePlanInput = { ...input, gate: 'gate2', plan: standard, design };

  test('always checks design waivers on the public request', () => {
    const request = { ...assessment, hashes: {}, decidedAt: '2026-03-02T00:00:00Z' };
    expect(evaluateGatePlan(request).issues).toStrictEqual([missing, unresolved]);
    expect(evaluateGatePlan({ ...request, incompleteness: [accepted] }).issues).toStrictEqual([missing]);
  });

  test('keeps unfinished design and defeaters out of Gate 1', () => {
    expect(evaluateGatePlan({ ...input, plan: standard, design })).toEqual({
      issues: [], warnings: [], formalTargets: [], combinedAllowed: false,
      auditRequired: false, proofRequired: false, defeaterRequirements: [],
    });
    expect(evaluateGatePlan({ ...input, plan: standard }).issues).toEqual([]);
    expect(evaluateGatePlan({ ...input, plan: standard, gate: 'gate2' }).issues).toEqual([
      { code: 'required_design_mode_missing', id: plan.featureId },
      { code: 'defeater_missing', id: high.id }, missing,
    ]);
  });

  test('requires every High challenge to be adjudicated, including mixed challenges', () => {
    expect(evaluateGatePlan(assessment)).toEqual({
      issues: [missing, unresolved], warnings: [{ code: 'defeater_unresolved', id: optional.id }],
      auditRequired: true, proofRequired: false, combinedAllowed: false,
      formalTargets: [], defeaterRequirements: [high.id, raised.id],
    });
    const assess = (entry: IncompletenessRecord) =>
      evaluateGatePlan({ ...assessment, incompleteness: [entry] }).issues;
    expect(assess(accepted)).toEqual([missing]);
    expect(assess({ ...accepted, status: 'proposed' })).toEqual([missing, unresolved]);
    expect(assess({ ...accepted, status: 'closed' })).toEqual([missing, unresolved]);
    expect(assess({ ...accepted, revisitAt: '2026-03-01' })).toEqual([
      { code: 'revisit_at_due', id: accepted.id }, missing, unresolved,
    ]);
    expect(evaluateGatePlan({
      ...assessment, incompleteness: [accepted],
      design: { ...exploration, defeaters: [{ ...open, requirements: [high.id, raised.id] }] },
    }).issues).toEqual([]);
  });

  test('requires an audit for Medium exploration and for Low combined standard design', () => {
    const exploratory = { ...plan, tailoring: 'exploratory-first' } as const;
    const combined = { ...input, gate: 'gate1+2', design: exploration } as const;
    expect(evaluateGatePlan({ ...combined, plan: exploratory }).auditRequired).toBe(false);
    expect(evaluateGatePlan({
      ...combined, plan: { ...exploratory, requirements: [low, medium] },
    }).auditRequired).toBe(true);
    expect(evaluateGatePlan({ ...combined, plan: { ...plan, tailoring: 'standard-e2e' } })).toEqual({
      issues: [], warnings: [], auditRequired: true, proofRequired: false,
      combinedAllowed: true, formalTargets: [], defeaterRequirements: [],
    });
  });
});

describe('retired definitions', () => {
  const retired = {
    requirements: [high.id], models: ['MODEL-old'], sessions: ['SES-old'], defeaters: ['DEF-old'],
  };
  const current = { ...plan, retired };
  const charter = {
    schemaVersion: 1, id: 'SES-out', feature: plan.featureId,
    requirements: [low.id], risks: ['RISK-REQ-a'],
  } as const;
  const design: FeatureDesign = {
    ...exploration, designModes: [
      ...exploration.designModes!, { mode: 'exploratory-sbtm', externalCharter: charter.id },
    ],
    defeaters: [{ id: 'DEF-live', requirements: [low.id], doubt: '通知の遅延' }],
  };
  const planDefinitions = [
    { id: low.id, kind: 'requirement', retired: false },
    { id: 'RISK-REQ-a', kind: 'risk', retired: false },
    { id: plan.featureId, kind: 'feature', retired: false },
  ];
  const designDefinitions = [
    { id: 'SES-live', kind: 'inlineSession', retired: false },
    { id: 'DEF-live', kind: 'defeater', retired: false },
    { id: charter.id, kind: 'externalSession', retired: false },
  ];
  const retiredDefinitions = [
    { id: high.id, kind: 'requirement', retired: true },
    { id: 'RISK-SPEC-c', kind: 'risk', retired: true },
    { id: 'MODEL-old', kind: 'model', retired: true },
    { id: 'DEF-old', kind: 'defeater', retired: true },
    { id: 'SES-old', kind: 'session', retired: true },
  ];

  test('separates active and historical IDs, including implicit risks and external charters', () => {
    expect(extractFeatureIds(plan)).toEqual({
      active: [low.id, 'RISK-REQ-a', plan.featureId], retired: [], definitions: planDefinitions,
    });
    expect(extractFeatureIds(current, design, [charter])).toEqual({
      active: [low.id, 'RISK-REQ-a', plan.featureId, 'SES-live', 'DEF-live', charter.id],
      retired: [high.id, 'RISK-SPEC-c', 'MODEL-old', 'DEF-old', 'SES-old'],
      definitions: [...planDefinitions, ...designDefinitions, ...retiredDefinitions],
    });
    expect(evaluateGatePlan({
      ...input, plan: current, gate: 'gate1+2', design, charters: [charter],
      questions: [{ ...question, requirements: [high.id] }],
      incompleteness: [
        { ...waiver, status: 'closed', requirements: [high.id] },
        { ...waiver, id: 'INC-old', status: 'closed', scope: 'design', defeaters: ['DEF-old'] },
      ],
    })).toEqual({
      issues: [], warnings: [{ code: 'defeater_unresolved', id: 'DEF-live' }],
      combinedAllowed: true, auditRequired: false, proofRequired: false,
      formalTargets: [], defeaterRequirements: [],
    });
  });

  test('rejects retired references from live designs and open waivers, leaving Gate 1 independent', () => {
    const linked: FeatureDesign = {
      ...design, defeaters: [{ id: 'DEF-new', requirements: [high.id], doubt: '廃止済み' }],
    };
    const stale = { ...charter, requirements: [high.id], risks: ['RISK-SPEC-c'] };
    const issue = { code: 'retired_reference', id: high.id };
    expect(evaluateGatePlan({ ...input, design: linked, plan: current }).issues).toEqual([]);
    expect(evaluateGatePlan({ ...input, charters: [stale], plan: current }).issues).toEqual([]);
    expect(evaluateGatePlan({
      ...input, plan: current, questions: [{ ...question, status: 'open', requirements: [high.id] }],
    }).issues).toEqual([issue, { code: 'open_question', id: question.id }]);
    expect(evaluateGatePlan({
      ...input, gate: 'gate2', design: linked, plan: current, charters: [stale],
      incompleteness: [
        { ...waiver, status: 'proposed', requirements: [high.id] },
        { ...waiver, id: 'INC-d', scope: 'design', defeaters: ['DEF-old'] },
      ],
    }).issues).toEqual([
      issue, { ...issue, id: 'DEF-old' }, issue, issue, { ...issue, id: 'RISK-SPEC-c' },
    ]);
  });

  test('checks exact references and case-insensitive uniqueness without reviving retired IDs', () => {
    expect(evaluateGatePlan({
      ...input, gate: 'gate2', plan: { ...plan, retired: { sessions: ['SES-LIVE'] } },
      design: exploration, questions: [{ ...question, requirements: ['REQ-A'] }],
    }).issues).toEqual([
      { code: 'duplicate_id', id: 'SES-LIVE' }, { code: 'undefined_reference', id: 'REQ-A' },
    ]);
    expect(evaluateGatePlan({
      ...input, plan: { ...current, lightBrief: { ...lightBrief, requirements: [high.id] } },
    }).issues).toEqual([{ code: 'retired_reference', id: high.id }]);
  });

  test('retires the entire feature and skips tailoring and all risk-dependent checks', () => {
    const archived: FeaturePlan = { ...current, requirements: [], tailoring: 'formal-critical' };
    const definitions = [...retiredDefinitions, { id: plan.featureId, kind: 'feature', retired: true }];
    expect(extractFeatureIds(archived)).toEqual({
      active: [], retired: [high.id, 'RISK-SPEC-c', 'MODEL-old', 'DEF-old', 'SES-old', plan.featureId],
      definitions,
    });
    expect(extractFeatureIds(archived, design, [charter])).toEqual({
      active: [],
      retired: [
        high.id, 'RISK-SPEC-c', 'MODEL-old', 'DEF-old', 'SES-old', plan.featureId,
        'SES-live', 'DEF-live', charter.id,
      ],
      definitions: [...definitions, ...designDefinitions.map((item) => ({ ...item, retired: true }))],
    });
    expect(evaluateGatePlan({ ...input, gate: 'gate1+2', plan: archived })).toEqual({
      issues: [{ code: 'feature_retired', id: plan.featureId }], warnings: [],
      combinedAllowed: false, auditRequired: false, proofRequired: false,
      formalTargets: [], defeaterRequirements: [],
    });
  });
});

test('requires a lightening rationale for each Medium requirement, independent of waiver coverage', () => {
  const raised = { ...medium, id: 'REQ-raised', risk: { impact: 2, probability: 3, effectiveLevel: 'Medium' } } as const;
  const assess = (requirements: string[]) => evaluateGatePlan({
    ...input, plan: { ...plan, requirements: [low, medium, raised], lightBrief: { ...lightBrief, requirements } },
    incompleteness: [{ ...waiver, requirements: [medium.id] }],
  }).issues;
  const missing = { code: 'light_brief_target_missing', id: raised.id };
  expect(assess([low.id])).toStrictEqual([{ ...missing, id: medium.id }, missing]);
  expect(assess([medium.id])).toStrictEqual([missing]);
  expect(assess([medium.id, raised.id])).toStrictEqual([]);
});
