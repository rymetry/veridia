import type {
  ApprovedTarget, DecisionRecord, FeatureDesign, FeaturePlan, FeatureRequirement, InlineModelDeclaration, PolicyReview,
} from '@veridia/schema';
import { describe, expect, test } from 'vitest';
import { evaluateGatePlan, type GatePlanInput } from '../src/gate-plan.ts';
import { extractFeatureIds } from '../src/requirement-lifecycle.ts';
import { audit, decision, hash, now, plan } from './gate-fixtures.ts';

const plain = plan.requirements[0]!;
const formal: FeatureRequirement = {
  ...plain, id: 'SPEC-bill',
  allocation: { formalZ3Mr: true, shiftLeftTarget: 'oracles', systemVerification: ['contract'] },
};
const key = { modelId: 'MODEL-bill', functionId: 'payableTotal' };
const target: ApprovedTarget = { ...key, requirements: [formal.id], policy: 'required' };
const planned: FeaturePlan = { ...plan, requirements: [formal, plain], formalTargets: [target] };
const mode: InlineModelDeclaration = {
  mode: 'formal-z3-mr', id: key.modelId, requirements: [formal.id], risks: ['RISK-SPEC-bill'],
};
const body = { requirements: [formal.id] };
const design: FeatureDesign = {
  schemaVersion: 1, designModes: [mode],
  formalModel: { functions: { payableTotal: body }, helpers: { discounted: {} } },
};
const input: GatePlanInput = {
  plan: planned, design: { schemaVersion: 1 }, gate: 'gate1',
  questions: [], incompleteness: [], charters: [], nowMs: now,
};
const sourceIssue = { code: 'source_incomplete', id: formal.id };
const mismatch = { code: 'formal_scope_mismatch', id: 'MODEL-bill/payableTotal' };

describe('planned and actual formal scope', () => {
  test('permits an unfinished design at Gate 1 and never implies a policy from tailoring', () => {
    expect(evaluateGatePlan(input)).toEqual({
      issues: [], warnings: [], formalTargets: [target], combinedAllowed: true,
      auditRequired: false, proofRequired: false, defeaterRequirements: [],
    });
    const critical: FeaturePlan = { ...planned, tailoring: 'formal-critical' };
    const noPolicy = { ...key, requirements: [formal.id] };
    expect(evaluateGatePlan({
      ...input, plan: { ...critical, formalTargets: [noPolicy] },
    })).toEqual({
      issues: [{ code: 'formal_policy_missing', id: mismatch.id }], warnings: [],
      formalTargets: [], combinedAllowed: false, auditRequired: true,
      proofRequired: false, defeaterRequirements: [],
    });
    expect(evaluateGatePlan({
      ...input, plan: { ...plan, tailoring: 'formal-critical' },
    }).issues).toEqual([{ code: 'formal_target_missing', id: plan.featureId }]);
  });

  test('distinguishes partial sources by requirement even in light briefs', () => {
    const assess = (source: FeatureRequirement['source'], other = source) => evaluateGatePlan({
      ...input, plan: { ...planned, requirements: [{ ...formal, source }, { ...plain, source: other }] },
    });
    const incomplete = {
      issues: [sourceIssue], warnings: [{ ...sourceIssue, id: plain.id }],
      formalTargets: [target], combinedAllowed: true,
      auditRequired: false, proofRequired: false, defeaterRequirements: [],
    };
    expect(assess(undefined)).toEqual(incomplete);
    expect(assess({ ref: '注文', text: '税込' })).toEqual(incomplete);
    expect(assess({ version: '2', text: '税込' })).toEqual(incomplete);
    expect(assess(undefined, plain.source)).toStrictEqual({ ...incomplete, warnings: [] });
    expect(assess(formal.source, { version: '2' })).toStrictEqual({ ...incomplete, issues: [] });
    expect(assess({ ref: '注文', version: '2' })).toEqual(incomplete);
  });

  test('rejects missing targets, unallocated targets and retired or unknown requirements', () => {
    const untraced = { ...formal, source: undefined };
    expect(evaluateGatePlan({
      ...input, plan: { ...planned, formalTargets: [], requirements: [untraced] },
    }).issues).toEqual([{ code: 'formal_target_missing', id: formal.id }, sourceIssue]);
    expect(evaluateGatePlan({
      ...input, plan: { ...planned, requirements: [{ ...untraced, allocation: undefined }] },
    }).issues).toEqual([{ code: 'formal_allocation_mismatch', id: formal.id }, sourceIssue]);
    expect(evaluateGatePlan({
      ...input, plan: { ...planned, formalTargets: undefined },
    }).issues).toEqual([{ code: 'formal_target_missing', id: formal.id }]);
    expect(evaluateGatePlan({
      ...input, plan: {
        ...planned, retired: { requirements: ['REQ-old'] },
        formalTargets: [{ ...target, requirements: [formal.id, plain.id, 'REQ-old', 'REQ-absent'] }],
      },
    }).issues).toEqual([
      { code: 'retired_reference', id: 'REQ-old' }, { code: 'undefined_reference', id: 'REQ-absent' },
      { code: 'formal_allocation_mismatch', id: plain.id },
    ]);
    expect(evaluateGatePlan({
      ...input, plan: { ...planned, retired: { models: ['MODEL-BILL'] } },
    }).issues).toEqual([{ code: 'duplicate_id', id: 'MODEL-BILL' }]);
  });

  test('compares the model declaration, function IDs and exact requirement sets at design gates', () => {
    const gate = { ...input, gate: 'gate2' } as const;
    const structured: FeatureDesign = {
      schemaVersion: 1, designModes: [{ ...mode, mode: 'structured-model' }],
    };
    expect(evaluateGatePlan({ ...gate, design: structured }).issues).toEqual([
      { code: 'duplicate_id', id: mode.id }, { code: 'design_model_missing', id: mode.id }, mismatch,
    ]);
    expect(evaluateGatePlan({ ...gate, design })).toEqual({
      issues: [], warnings: [], formalTargets: [target], combinedAllowed: true,
      auditRequired: false, proofRequired: true, defeaterRequirements: [],
    });
    expect(evaluateGatePlan(gate).issues).toEqual([mismatch]);
    expect(evaluateGatePlan({
      ...input, gate: 'gate1+2', design, plan: { ...plan, requirements: [{ ...formal, allocation: undefined }] },
    }).issues).toEqual([
      { ...mismatch, id: mode.id }, mismatch,
    ]);
    const check = (functions: unknown) => evaluateGatePlan({
      ...gate, design: { ...design, formalModel: { functions } },
    }).issues;
    expect(check(null)).toEqual([{ code: 'design_model_missing', id: mode.id }, mismatch]);
    expect(check({ payableTotal: {} })).toEqual([mismatch]);
    expect(check({ payableTotal: { requirements: [plain.id] } })).toEqual([mismatch]);
    expect(check({ payableTotal: { requirements: [formal.id, plain.id] } })).toEqual([mismatch]);
    expect(check({ payableTotal: body, extra: body })).toEqual([{ ...mismatch, id: 'MODEL-bill/extra' }]);
    expect(evaluateGatePlan({
      ...gate, design: { ...design, designModes: [{ ...mode, id: 'MODEL-other' }] },
    }).issues).toEqual([mismatch, { ...mismatch, id: 'MODEL-other/payableTotal' }]);
    expect(evaluateGatePlan({
      ...gate, design: { ...design, designModes: [] },
    }).issues).toEqual([{ code: 'undeclared_design_model', id: plan.featureId }, mismatch]);
  });

  test('requires each function to match even if the model-wide requirement set is unchanged', () => {
    const second = { ...formal, id: 'SPEC-tax' };
    const tax = { ...target, requirements: [second.id], functionId: 'tax' };
    const pair: FeaturePlan = {
      ...planned, requirements: [formal, second], formalTargets: [tax, target],
    };
    const both: FeatureDesign = {
      ...design,
      designModes: [{ ...mode, requirements: [formal.id, second.id], risks: ['RISK-SPEC-bill', 'RISK-SPEC-tax'] }],
      formalModel: { functions: { payableTotal: body, tax: { requirements: [second.id] } } },
    };
    expect(extractFeatureIds(pair, both).active).toEqual([
      formal.id, 'RISK-SPEC-bill', second.id, 'RISK-SPEC-tax', plan.featureId, key.modelId,
    ]);
    const combined = { ...input, gate: 'gate1+2', plan: pair, design: both } as const;
    expect(evaluateGatePlan(combined).issues).toEqual([]);
    const partial = { ...mode, requirements: [formal.id, 'REQ-other'] };
    expect(evaluateGatePlan({
      ...combined, design: { ...both, designModes: [partial] },
    }).issues).toEqual([
      { code: 'undefined_reference', id: 'REQ-other' }, { ...mismatch, id: mode.id },
    ]);
    expect(evaluateGatePlan({
      ...combined, design: { ...both, formalModel: {
        functions: { payableTotal: { requirements: [second.id] }, tax: body },
      } },
    }).issues).toEqual([{ ...mismatch, id: 'MODEL-bill/tax' }, mismatch]);
  });
});

describe('policy review against the previous plan approval', () => {
  const proof = { status: 'valid', digest: hash('証明') } as const;
  const approval = { ...decision('gate1+2', 1), proof };
  const previousPlans = [{ ...approval, formalTargets: [target] }];
  const policyReview = {
    previousDecisionId: approval.id, reason: '対象の再編', lostGuarantee: '出力の一意性',
    alternativeVerification: '契約例の照合', mappings: [],
  };
  const required = { code: 'policy_review_required', id: approval.id };
  const invalid = { code: 'policy_mapping_invalid', id: mismatch.id };
  const diagnostic = { ...target, policy: 'diagnostic' } as const;
  const priced = { ...key, functionId: 'priced' };
  const tax = { ...key, functionId: 'tax' };

  function assess(previousPlans: readonly DecisionRecord[], policyReview?: PolicyReview, formalTargets = [diagnostic] as readonly ApprovedTarget[]) {
    return evaluateGatePlan({ ...input, previousPlans, plan: { ...planned, formalTargets, policyReview } }).issues;
  }

  test.each(['gate1', 'gate2', 'gate1+2'] as const)('retains old and new obligations when a %s rejection conflicts with a combined downgrade', (gate) => {
    const downgrade = {
      ...decision('gate1+2', 2), proof, formalTargets: [diagnostic, { ...target, ...tax }], policyReview,
    };
    const rejected = { ...decision(gate, 2), id: gate === 'gate1+2' ? 'GATE12-rejected' : decision(gate, 2).id, outcome: 'rejected' as const };
    const lost = { ...required, id: downgrade.id };
    for (const round of [[rejected, downgrade], [downgrade, rejected]]) {
      const history = [...previousPlans, ...round];
      expect(assess(history)).toStrictEqual([required, lost]);
      expect(assess(history, policyReview)).toStrictEqual([lost]);
      expect(assess(history, {
        ...policyReview, additionalDecisionIds: [downgrade.id], mappings: [{ from: tax, to: [] }],
      })).toStrictEqual([]);
    }
    expect(assess([...previousPlans, downgrade])).toStrictEqual([lost]);
  });

  test('keeps obligations across incomplete proof and audit findings', () => {
    const downgrade = { ...decision('gate1+2', 2), proof, formalTargets: [diagnostic], policyReview };
    const summary = audit(downgrade.inputHashes);
    const findings = { ...summary, unresolvedFindings: { ...summary.unresolvedFindings, P0: 1 } };
    expect(assess([...previousPlans, { ...downgrade, proof: { status: 'incomplete' } }])).toStrictEqual([required]);
    expect(assess([...previousPlans, { ...downgrade, audit: findings }])).toStrictEqual([required]);
    expect(assess([...previousPlans, { ...downgrade, audit: summary }])).toStrictEqual([]);
  });

  test('requires a new review after an intermediate approval disappears until recovery or restoration', () => {
    const initial = { ...decision('gate1', 0), formalTargets: [diagnostic] };
    const later = { ...decision('gate1', 2), formalTargets: [diagnostic], policyReview };
    const retry = { ...decision('gate1', 3), formalTargets: [diagnostic] };
    const missing = [initial, later];
    const pending = [{ ...required, id: later.id }];
    expect(assess(missing)).toStrictEqual(pending);
    expect(assess([...missing, retry])).toStrictEqual(pending);
    expect(assess([...missing, { ...retry, policyReview: { ...policyReview, previousDecisionId: later.id } }])).toStrictEqual([]);
    expect(assess([...missing, ...previousPlans])).toStrictEqual([]);
  });

  test('requires both reevaluation and a complete mapping of known targets on an orphaned approval', () => {
    const orphan = { ...decision('gate1', 2), formalTargets: [target], policyReview };
    const review = { ...policyReview, previousDecisionId: orphan.id };
    const renamed = [{ ...target, ...priced }];
    expect(assess([orphan], undefined, [target])).toStrictEqual([{ ...required, id: orphan.id }]);
    expect(assess([orphan], review, renamed)).toStrictEqual([invalid]);
    expect(assess([orphan], { ...review, mappings: [{ from: key, to: [priced] }] }, renamed)).toStrictEqual([]);
  });

  test('checks mappings during whole-plan review even when all known targets are unchanged', () => {
    const legacy = { ...decision('gate1', 1), id: 'GATE1-legacy' };
    const check = (mappings: PolicyReview['mappings']) =>
      assess([...previousPlans, legacy], { ...policyReview, additionalDecisionIds: [legacy.id], mappings }, [target]);
    const unchanged = { from: key, to: [key] };
    expect(check([unchanged])).toStrictEqual([]);
    expect(check([{ from: tax, to: [key] }])).toStrictEqual([{ ...invalid, id: 'MODEL-bill/tax' }]);
    expect(check([{ from: key, to: [tax] }])).toStrictEqual([invalid]);
    expect(check([unchanged, unchanged])).toStrictEqual([invalid]);
  });

  test('allows a documented rename to remain on an unchanged plan and checks against the cited source', () => {
    const renamed = [{ ...target, ...priced }];
    const mapping = { from: key, to: [priced] };
    const review = { ...policyReview, mappings: [mapping] };
    const accepted = { ...decision('gate1', 2), formalTargets: renamed, policyReview: review };
    const history = [...previousPlans, accepted];
    expect(assess(history, review, renamed)).toStrictEqual([]);
    expect(assess(history, { ...review, reason: '再評価' }, renamed)).toStrictEqual([]);
    expect(assess(history, { ...review, previousDecisionId: accepted.id }, renamed)).toStrictEqual([invalid]);
    expect(assess(history, { ...review, mappings: [{ from: key, to: [tax] }] }, renamed)).toStrictEqual([invalid]);
    expect(assess(history, { ...review, mappings: [mapping, mapping] }, renamed)).toStrictEqual([invalid]);
  });

  test('binds downgrades to the last decision but does not block upgrades or independent Gate 2', () => {
    const downgraded = { ...planned, formalTargets: [diagnostic] };
    const assess = (plan: FeaturePlan) => evaluateGatePlan({ ...input, previousPlans, plan }).issues;
    expect(assess(planned)).toEqual([]);
    expect(assess(downgraded)).toEqual([required]);
    expect(evaluateGatePlan({
      ...input, plan: downgraded, previousPlans: [{ ...approval, formalTargets: [diagnostic] }],
    }).issues).toEqual([]);
    expect(assess({
      ...downgraded, policyReview: { ...policyReview, previousDecisionId: 'GATE1-older' },
    })).toEqual([{ code: 'undefined_reference', id: 'GATE1-older' }, required]);
    expect(assess({ ...downgraded, policyReview })).toEqual([]);
    expect(evaluateGatePlan({
      ...input, gate: 'gate2', design, previousPlans, plan: downgraded,
    }).issues).toEqual([]);
    expect(evaluateGatePlan({
      ...input, previousPlans: [{ ...approval, formalTargets: [diagnostic] }],
    }).issues).toEqual([]);
  });

  test('requires explicit whole-plan review for unknown policy and distinguishes known-empty scope', () => {
    const assess = (plan: FeaturePlan) => evaluateGatePlan({ ...input, previousPlans: [approval], plan }).issues;
    expect(assess(planned)).toEqual([required]);
    expect(assess({ ...planned, policyReview })).toEqual([]);
    expect(assess({
      ...planned, policyReview: { ...policyReview, mappings: [{ from: key, to: [key] }] },
    })).toEqual([required, invalid]);
    expect(evaluateGatePlan({
      ...input, previousPlans: [{ ...approval, formalTargets: [] }],
    }).issues).toEqual([]);
  });

  test('checks every renamed or split destination and permits a documented deletion', () => {
    const split = { ...planned, formalTargets: [{ ...target, ...priced }, { ...diagnostic, ...tax }] };
    const renamed = { ...planned, formalTargets: [{ ...target, ...priced }] };
    const assess = (plan: FeaturePlan, mappings?: NonNullable<FeaturePlan['policyReview']>['mappings']) =>
      evaluateGatePlan({
        ...input, previousPlans, plan: mappings ? { ...plan, policyReview: { ...policyReview, mappings } } : plan,
      }).issues;
    expect(assess(renamed)).toEqual([required]);
    expect(assess(renamed, [{ from: key, to: [] }])).toEqual([invalid]);
    expect(assess(renamed, [{ from: key, to: [priced] }])).toEqual([]);
    expect(assess(split, [{ from: key, to: [priced] }])).toEqual([invalid]);
    expect(assess(split, [{ from: key, to: [priced, tax] }])).toEqual([]);
    expect(assess(plan)).toEqual([required]);
    expect(assess(plan, [])).toEqual([invalid]);
    expect(assess(plan, [{ from: key, to: [] }])).toEqual([]);
    expect(assess(plan, [{ from: key, to: [key] }])).toEqual([invalid]);
    expect(assess(plan, [{ from: key, to: [] }, { from: key, to: [] }])).toEqual([invalid]);
    expect(assess(plan, [{ from: key, to: [] }, { from: tax, to: [] }])).toEqual([
      { ...invalid, id: 'MODEL-bill/tax' },
    ]);
  });

  test('distinguishes independent functions from destinations sharing a transferred requirement', () => {
    const extra = { ...formal, id: 'REQ-extra' };
    const unrelated = { ...target, ...tax, requirements: [extra.id] };
    const origin = { ...target, ...priced };
    const review = { ...policyReview, mappings: [{ from: key, to: [priced] }] };
    const renamed = {
      ...planned, requirements: [formal, extra], policyReview: review,
      formalTargets: [origin, unrelated],
    };
    expect(evaluateGatePlan({ ...input, previousPlans, plan: renamed }).issues).toEqual([]);
    const mixed = { ...unrelated, requirements: [extra.id, formal.id] };
    const split = { ...renamed, formalTargets: [origin, mixed] };
    expect(evaluateGatePlan({ ...input, previousPlans, plan: split }).issues).toEqual([invalid]);
    expect(evaluateGatePlan({
      ...input, previousPlans: [{ ...approval, formalTargets: [target, mixed] }], plan: split,
    }).issues).toEqual([]);
  });

  test('requires a mapping for every lost target across tied policies', () => {
    const second = { ...approval, id: 'GATE12-tax', formalTargets: [{ ...target, ...tax }] };
    const tied = [...previousPlans, second];
    const first = { from: key, to: [] };
    const assess = (mappings: NonNullable<FeaturePlan['policyReview']>['mappings']) =>
      evaluateGatePlan({
        ...input, previousPlans: tied, plan: { ...plan, policyReview: { ...policyReview, additionalDecisionIds: [second.id], mappings } },
      }).issues;
    expect(assess([first])).toEqual([{ ...invalid, id: 'MODEL-bill/tax' }]);
    expect(assess([first, { from: tax, to: [] }])).toEqual([]);
    expect(evaluateGatePlan({ ...input, previousPlans: tied, plan }).issues)
      .toEqual([required, { ...required, id: second.id }]);
  });

  test('compares transferred requirements within each approval when earlier scopes disagree', () => {
    const extra = { ...formal, id: 'REQ-extra' };
    const independent = { ...target, ...tax, requirements: [extra.id] };
    const mixed = { ...independent, requirements: [extra.id, formal.id] };
    const check = (first: ApprovedTarget, second: ApprovedTarget, to: (typeof key)[]) =>
      evaluateGatePlan({
        ...input, previousPlans: [
          { ...approval, formalTargets: [target, first] },
          { ...approval, id: 'GATE12-other', formalTargets: [second] },
        ],
        plan: {
          ...planned, requirements: [formal, extra], formalTargets: [mixed],
          policyReview: { ...policyReview, mappings: [{ from: key, to }] },
        },
      }).issues;
    expect(check(independent, mixed, [])).toEqual([invalid]);
    expect(check(independent, mixed, [tax])).toEqual([]);
    expect(check(mixed, independent, [])).toEqual([]);
  });

  test('detects losing a requirement without renaming the original target in combined approval', () => {
    const old = { ...target, requirements: [plain.id, formal.id] };
    const combined = {
      ...input, gate: 'gate1+2', design, previousPlans: [{ ...approval, formalTargets: [old] }],
    } as const;
    expect(evaluateGatePlan(combined).issues).toEqual([required]);
    expect(evaluateGatePlan({ ...combined, plan: { ...planned, policyReview } }).issues).toEqual([invalid]);
    expect(evaluateGatePlan({
      ...combined, plan: {
        ...planned, policyReview: { ...policyReview, mappings: [{ from: key, to: [] }] },
      },
    }).issues).toEqual([invalid]);
    expect(evaluateGatePlan({
      ...combined, plan: {
        ...planned, policyReview: { ...policyReview, mappings: [{ from: key, to: [key] }] },
      },
    }).issues).toEqual([]);
  });
});

test('rejects a plan that would require more than one formal model and duplicate actual requirements', () => {
  const extra = { ...target, modelId: 'MODEL-other', functionId: 'tax' };
  expect(evaluateGatePlan({
    ...input, plan: { ...planned, formalTargets: [target, extra] },
  }).issues).toStrictEqual([{ code: 'multiple_formal_models', id: plan.featureId }]);
  const duplicate = { requirements: [formal.id, formal.id] };
  expect(evaluateGatePlan({
    ...input, gate: 'gate2', design: { ...design, formalModel: { functions: { payableTotal: duplicate } } },
  }).issues).toStrictEqual([mismatch]);
});

test('treats removal of a required policy as loss and emits one issue per invalid mapping', () => {
  const old = { ...decision('gate1', 1), formalTargets: [target] };
  const assess = (next: FeaturePlan) => evaluateGatePlan({ ...input, previousPlans: [old], plan: next }).issues;
  expect(assess({ ...planned, formalTargets: [{ ...target, policy: undefined }] })).toStrictEqual([
    { code: 'formal_policy_missing', id: mismatch.id },
    { code: 'policy_review_required', id: old.id },
  ]);
  const renamed = { ...target, functionId: 'renamed' };
  const destination = { ...key, functionId: renamed.functionId };
  const policyReview = {
    previousDecisionId: old.id, reason: '改名', lostGuarantee: '一意性', alternativeVerification: '照合',
    mappings: [{ from: key, to: [destination] }, { from: key, to: [] }],
  };
  expect(assess({ ...planned, formalTargets: [renamed], policyReview })).toStrictEqual([
    { code: 'policy_mapping_invalid', id: mismatch.id },
  ]);
});

test('considers only approved plans of the same feature, in chronological order', () => {
  const older = { ...decision('gate1', 1), formalTargets: [target] };
  const promoted = { ...decision('gate1+2', 3), formalTargets: [target], proof: { status: 'valid', digest: hash('証明') } } as const;
  const downgrade = { ...planned, formalTargets: [{ ...target, policy: 'diagnostic' as const }] };
  const assess = (previousPlans: GatePlanInput['previousPlans']) =>
    evaluateGatePlan({ ...input, previousPlans, plan: downgrade }).issues;
  expect(assess([{ ...older, feature: 'FEAT-elsewhere' }])).toStrictEqual([]);
  expect(assess([{ ...decision('gate2', 4), formalTargets: [target] }])).toStrictEqual([]);
  expect(assess([{ ...older, outcome: 'rejected' }])).toStrictEqual([]);
  expect(assess([promoted, older])).toStrictEqual([{ code: 'policy_review_required', id: promoted.id }]);
  expect(assess([older, promoted])).toStrictEqual([{ code: 'policy_review_required', id: promoted.id }]);
  expect(() => evaluateGatePlan({ ...input, nowMs: NaN })).toThrow(/基準時刻/);
});
