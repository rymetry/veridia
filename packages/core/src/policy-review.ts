import {
  compareTimestamps, type ApprovedTarget, type DecisionRecord, type FeatureDesign,
  type FeaturePlan, type FormalTarget, type PolicyReview,
} from '@veridia/schema';
import { canonicalJson } from './gate-inputs.ts';
import type { GateIssue } from './gate-issue.ts';
import { isPlainRecord } from './workspace-facts.ts';

export function targetId(target: Pick<FormalTarget, 'modelId' | 'functionId'>) {
  return `${target.modelId}/${target.functionId}`;
}

export interface PolicyHistory {
  readonly previousPlans: readonly DecisionRecord[];
  readonly resolvePlan: (id: string) => DecisionRecord | GateIssue;
  readonly unknown: ReadonlySet<string>;
  readonly lastReview?: PolicyReview;
}

export function emptyPolicyHistory(resolvePlan: PolicyHistory['resolvePlan']): PolicyHistory {
  return { previousPlans: [], unknown: new Set(), resolvePlan };
}

export function advancePolicy(
  history: PolicyHistory, approvals: readonly DecisionRecord[], blocked: boolean,
): { policies: PolicyHistory; applied: boolean } {
  const unknown = new Set(history.unknown);
  for (const record of approvals) {
    const { issues, references } = assessPolicy(record, history);
    if (!record.formalTargets || references.size) {
      unknown.add(record.id);
    } else if (!blocked && !issues.length) {
      return {
        applied: true,
        policies: { ...emptyPolicyHistory(history.resolvePlan), previousPlans: approvals, lastReview: record.policyReview },
      };
    }
  }
  return {
    applied: false,
    policies: { ...history, previousPlans: history.previousPlans.concat(approvals), unknown },
  };
}

type PolicyPlan = Pick<FeaturePlan, 'policyReview' | 'formalTargets'>;

export function checkPolicyReview(plan: PolicyPlan, history: PolicyHistory): GateIssue[] {
  const { references, issues } = assessPolicy(plan, history);
  return [...references.values(), ...issues];
}

export function policyDecisionIds(review: PolicyReview) {
  return [review.previousDecisionId, ...(review.additionalDecisionIds ?? [])];
}

function targetsById<T extends FormalTarget>(targets: readonly T[] | undefined) {
  return new Map(targets?.map((target) => [targetId(target), target]));
}

export function assessPolicy(
  plan: PolicyPlan,
  { previousPlans, resolvePlan, unknown, lastReview }: PolicyHistory,
) {
  const review = plan.policyReview;
  const after = targetsById(plan.formalTargets);
  const known = new Set<string>();
  const affected = new Set<string>();
  const transfers: { old: ApprovedTarget; before: Map<string, ApprovedTarget> }[] = [];
  for (const decision of previousPlans) {
    if (unknown.has(decision.id)) affected.add(decision.id);
    // 同刻の別の承認に同じ要求があっても、この承認からの移動とは別に検査する。
    const before = targetsById(decision.formalTargets);
    for (const [key, old] of before) {
      known.add(key);
      const current = after.get(key);
      if (!current || old.requirements.some((id) => !current.requirements.includes(id))
          || (old.policy === 'required' && current.policy !== 'required')) {
        affected.add(decision.id);
      }
    }
    if (affected.has(decision.id)) {
      for (const old of before.values()) transfers.push({ old, before });
    }
  }
  const issues: GateIssue[] = [];
  const references = new Map<number, GateIssue>();
  const outstanding = new Set(affected);
  const sources = affected.size ? known : new Set<string>();
  const canReusePriorMappings = !affected.size && review && lastReview && canonicalJson(lastReview) === canonicalJson(review);
  if (review) {
    const through = previousPlans.at(-1);
    const declared = affected.size || canReusePriorMappings
      ? undefined : new Set(review.mappings.map(({ from }) => targetId(from)));
    for (const [position, id] of policyDecisionIds(review).entries()) {
      const decision = resolvePlan(id);
      if ('code' in decision) {
        references.set(position, decision);
        continue;
      }
      if (!through || decision.outcome === 'rejected' || compareTimestamps(decision.decidedAt, through.decidedAt) > 0) {
        references.set(position, { code: 'undefined_reference', id });
        continue;
      }
      if (known.size || !review.mappings.length) outstanding.delete(id);
      if (!declared) continue;
      const before = targetsById(decision.formalTargets);
      for (const [key, old] of before) {
        if (!declared.has(key)) continue;
        sources.add(key);
        transfers.push({ old, before });
      }
    }
  }
  for (const id of outstanding) issues.push({ code: 'policy_review_required', id });
  if (review) {
    const mappings = new Map<string, Set<string>>();
    const invalid = new Set<string>();
    for (const { from, to } of review.mappings) {
      const id = targetId(from);
      const destinations = new Set(to.map(targetId));
      const invalidSource = !sources.has(id) || (after.has(id) && !destinations.has(id));
      if ((!canReusePriorMappings && invalidSource) || mappings.has(id) || to.some((target) => !after.has(targetId(target)))) {
        invalid.add(id);
      } else {
        mappings.set(id, destinations);
      }
    }
    for (const { old, before } of transfers) {
      const id = targetId(old);
      const current = after.get(id);
      const destinations = mappings.get(id);
      const sameScope = current && old.requirements.every((r) => current.requirements.includes(r));
      if (!destinations && (sameScope || outstanding.size)) continue;
      const missingDestination = [...after].some(([key, target]) => !destinations?.has(key) &&
        target.requirements.some((r) =>
          old.requirements.includes(r) && !before.get(key)?.requirements.includes(r))
      );
      if (!destinations || missingDestination) invalid.add(id);
    }
    for (const id of invalid) issues.push({ code: 'policy_mapping_invalid', id });
  }
  return { issues, references };
}

function sameRequirements(expected: readonly string[], actual: unknown): boolean {
  if (!Array.isArray(actual)) return false;
  const ids = new Set(actual);
  return ids.size === actual.length && ids.size === new Set(expected).size && expected.every((id) => ids.has(id));
}

export function checkFormalScope(plan: FeaturePlan, design: FeatureDesign) {
  const targets = plan.formalTargets ?? [];
  const mode = design.designModes?.find((item) => item.mode === 'formal-z3-mr');
  const issues: GateIssue[] = [];
  const actual = new Map<string, unknown>();
  if (mode && 'id' in mode) {
    const functions = design.formalModel?.functions;
    if (!sameRequirements(targets.flatMap((t) => t.requirements), mode.requirements)) {
      issues.push({ code: 'formal_scope_mismatch', id: mode.id });
    }
    if (isPlainRecord(functions)) {
      for (const [functionId, body] of Object.entries(functions)) {
        actual.set(targetId({ modelId: mode.id, functionId }), body);
      }
    } else {
      issues.push({ code: 'design_model_missing', id: mode.id });
    }
  } else if (design.formalModel) {
    issues.push({ code: 'undeclared_design_model', id: plan.featureId });
  }
  for (const target of targets) {
    const id = targetId(target);
    const body = actual.get(id);
    if (!isPlainRecord(body) || !sameRequirements(target.requirements, body.requirements)) {
      issues.push({ code: 'formal_scope_mismatch', id });
    }
    actual.delete(id);
  }
  for (const id of actual.keys()) issues.push({ code: 'formal_scope_mismatch', id });
  return issues;
}
