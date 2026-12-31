import type { ApprovedTarget, DecisionRecord, FeatureDesign, FeaturePlan, FormalTarget } from '@veridia/schema';
import { isPlainRecord } from './workspace-facts.ts';

export function targetId(target: Pick<FormalTarget, 'modelId' | 'functionId'>) {
  return `${target.modelId}/${target.functionId}`;
}

export function checkPolicyReview(plan: FeaturePlan, previous: readonly DecisionRecord[]) {
  const review = plan.policyReview;
  const after = new Map(plan.formalTargets?.map((target) => [targetId(target), target]));
  const known = new Set<string>();
  const affected = new Set<string>();
  const changed: { old: ApprovedTarget; before: Map<string, ApprovedTarget> }[] = [];
  for (const decision of previous) {
    if (!decision.formalTargets) affected.add(decision.id);
    // 同刻の別の承認に同じ要求があっても、この承認からの移動とは別に検査する。
    const before = new Map(decision.formalTargets?.map((target) => [targetId(target), target]));
    for (const [key, old] of before) {
      known.add(key);
      const current = after.get(key);
      if (!current || old.requirements.some((id) => !current.requirements.includes(id))
          || (old.policy === 'required' && current.policy === 'diagnostic')) {
        affected.add(decision.id);
        changed.push({ old, before });
      }
    }
  }
  if (!review || !affected.has(review.previousDecisionId) || (!known.size && review.mappings.length)) {
    return [...affected].map((id) => ({ code: 'policy_review_required', id }));
  }

  const mappings = new Map<string, Set<string>>();
  const issues: { code: string; id: string }[] = [];
  for (const { from, to } of review.mappings) {
    const id = targetId(from);
    const destinations = new Set(to.map(targetId));
    if (!known.has(id) || mappings.has(id) || to.some((target) => !after.has(targetId(target)))) {
      issues.push({ code: 'policy_mapping_invalid', id });
    }
    mappings.set(id, destinations);
  }
  for (const { old, before } of changed) {
    const id = targetId(old);
    const current = after.get(id);
    const destinations = mappings.get(id);
    const sameScope = current && old.requirements.every((r) => current.requirements.includes(r));
    if (!destinations && sameScope) continue;
    const missingDestination = [...after].some(([key, target]) => !destinations?.has(key) && (
      key === id || target.requirements.some((r) =>
        old.requirements.includes(r) && !before.get(key)?.requirements.includes(r))
    ));
    if (!destinations || missingDestination) issues.push({ code: 'policy_mapping_invalid', id });
  }
  return issues;
}

function sameRequirements(expected: readonly string[], actual: unknown): boolean {
  if (!Array.isArray(actual)) return false;
  const ids = new Set(actual);
  return ids.size === new Set(expected).size && expected.every((id) => ids.has(id));
}

export function checkFormalScope(plan: FeaturePlan, design: FeatureDesign) {
  const targets = plan.formalTargets ?? [];
  const mode = design.designModes?.find((item) => item.mode === 'formal-z3-mr');
  const issues: { code: string; id: string }[] = [];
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
