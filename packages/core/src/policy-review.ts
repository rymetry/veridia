import {
  compareTimestamps, type DecisionRecord, type FeatureDesign,
  type FeaturePlan, type FormalTarget, type PolicyReview,
} from '@veridia/schema';
import { canonicalJson } from './gate-inputs.ts';
import { decisionRounds } from './decision-rounds.ts';
import type { GateIssue } from './gate-issue.ts';
import { isPlainRecord } from './workspace-facts.ts';

export function targetId(target: Pick<FormalTarget, 'modelId' | 'functionId'>) {
  return `${target.modelId}/${target.functionId}`;
}

export interface PolicyHistory {
  readonly previousPlans: readonly DecisionRecord[];
  readonly resolvePlan: (id: string) => DecisionRecord | GateIssue;
  readonly unknown: ReadonlySet<string>;
  readonly lastApplied?: DecisionRecord;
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
        policies: { ...emptyPolicyHistory(history.resolvePlan), previousPlans: approvals, lastApplied: record },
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

function assignments(plans: readonly DecisionRecord[]) {
  const byTarget = new Map<string, Set<string>>();
  for (const plan of plans) {
    for (const target of plan.formalTargets ?? []) {
      const key = targetId(target);
      const requirements = byTarget.get(key) ?? new Set<string>();
      for (const id of target.requirements) requirements.add(id);
      byTarget.set(key, requirements);
    }
  }
  return byTarget;
}

export function assessPolicy(
  plan: PolicyPlan,
  { previousPlans, resolvePlan, unknown, lastApplied }: PolicyHistory,
) {
  const review = plan.policyReview;
  const lastReview = lastApplied?.policyReview;
  const after = new Map(plan.formalTargets?.map((target) => [targetId(target), target]));
  const hasTargets = previousPlans.some(decision => decision.formalTargets?.length);
  const affected = new Set<string>();
  const requiredMappings = new Set<string>();
  const comparisonPlans = new Set<DecisionRecord>();
  for (const decision of previousPlans) {
    if (unknown.has(decision.id)) affected.add(decision.id);
    for (const old of decision.formalTargets ?? []) {
      const key = targetId(old);
      const current = after.get(key);
      const lostScope = !current || old.requirements.some((id) => !current.requirements.includes(id));
      if (lostScope) requiredMappings.add(key);
      if (lostScope || (old.policy === 'required' && current.policy !== 'required')) affected.add(decision.id);
    }
    if (affected.has(decision.id)) comparisonPlans.add(decision);
  }
  const issues: GateIssue[] = [];
  const references = new Map<number, GateIssue>();
  const outstanding = new Set(affected);
  const canReusePriorMappings = !affected.size && review && lastReview && canonicalJson(lastReview) === canonicalJson(review);
  const referencedTargets = new Set<string>();
  if (review) {
    const through = previousPlans.at(-1);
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
      if (!canReusePriorMappings) comparisonPlans.add(decision);
      for (const target of decision.formalTargets ?? []) referencedTargets.add(targetId(target));
      if (hasTargets || !review.mappings.length) outstanding.delete(id);
    }
  }
  for (const id of outstanding) issues.push({ code: 'policy_review_required', id });
  if (review) {
    const comparisons = [...comparisonPlans].map(decision => assignments([decision]));
    const sources = affected.size ? new Set<string>() : referencedTargets;
    if (affected.size) {
      // 不成立の決裁が保護する対象を、そのまま再試行の移転元にはできない。
      // 適用済み、変更元、明示した参照先の各時点で既知の配分を使う。
      const compared = new Set([...comparisonPlans].map(decision => decision.id));
      for (const round of decisionRounds(previousPlans)) {
        if (!round.some(d => d === lastApplied || compared.has(d.id))) continue;
        const before = assignments(round);
        comparisons.push(before);
        for (const id of before.keys()) sources.add(id);
      }
    }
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
    if (!outstanding.size) {
      for (const id of requiredMappings) if (!mappings.has(id)) invalid.add(id);
    }
    for (const before of comparisons) {
      for (const [id, requirements] of before) {
        const destinations = mappings.get(id);
        if (!destinations) continue;
        const missingDestination = [...after].some(([key, target]) => !destinations.has(key) &&
          target.requirements.some(r => requirements.has(r) && !before.get(key)?.has(r))
        );
        if (missingDestination) invalid.add(id);
      }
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
