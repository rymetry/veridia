import {
  compareTimestamps, type ApprovedTarget, type DecisionRecord, type FeatureDesign, type FeaturePlan, type FormalTarget,
} from '@veridia/schema';
import type { GateIssue } from './gate-issue.ts';
import { isPlainRecord } from './workspace-facts.ts';

export function targetId(target: Pick<FormalTarget, 'modelId' | 'functionId'>) {
  return `${target.modelId}/${target.functionId}`;
}

interface PolicyHistory {
  readonly previousPlans: readonly DecisionRecord[];
  readonly ids: ReadonlySet<string>;
}

// 現在の正本の鮮度では、過去の時点で降格が承認されたかを判断できない。
// 当時の対象と根拠を同刻ごとに検査し、比較元だけを進める。決裁の効力は復活させない。
export function policyHistory(records: readonly DecisionRecord[], feature: string): PolicyHistory {
  const ordered = records.filter((d) => d.feature === feature && d.gate !== 'gate2')
    .sort((a, b) => compareTimestamps(a.decidedAt, b.decidedAt));
  let previousPlans: DecisionRecord[] = [];
  const ids = new Set<string>();
  let group: DecisionRecord[] = [];
  function advance() {
    const approved = group.filter((d) => d.outcome === 'approved');
    const next: DecisionRecord[] = [];
    let retain = group.length > 1;
    for (const record of approved) {
      if (!record.formalTargets) {
        retain = true;
        next.push(record);
        continue;
      }
      const problems = checkPolicyReview(record, { previousPlans, ids });
      if (!problems.length) next.push(record);
      else if (!previousPlans.length) next.push({ ...record, formalTargets: undefined });
    }
    if (next.length) previousPlans = retain ? previousPlans.concat(next) : next;
    for (const record of approved) ids.add(record.id);
  }
  for (const record of ordered) {
    const head = group[0];
    if (head && compareTimestamps(head.decidedAt, record.decidedAt) !== 0) {
      advance();
      group = [];
    }
    group.push(record);
  }
  advance();
  return { previousPlans, ids };
}

export function checkPolicyReview(
  plan: Pick<FeaturePlan, 'policyReview' | 'formalTargets'>,
  { previousPlans, ids }: PolicyHistory,
): GateIssue[] {
  const review = plan.policyReview;
  const after = new Map(plan.formalTargets?.map((target) => [targetId(target), target]));
  const known = new Set<string>();
  const affected = new Set<string>();
  const changed: { old: ApprovedTarget; before: Map<string, ApprovedTarget> }[] = [];
  for (const decision of previousPlans) {
    if (!decision.formalTargets) affected.add(decision.id);
    // 同刻の別の承認に同じ要求があっても、この承認からの移動とは別に検査する。
    const before = new Map(decision.formalTargets?.map((target) => [targetId(target), target]));
    for (const [key, old] of before) {
      known.add(key);
      const current = after.get(key);
      if (!current || old.requirements.some((id) => !current.requirements.includes(id))
          || (old.policy === 'required' && current.policy !== 'required')) {
        affected.add(decision.id);
        changed.push({ old, before });
      }
    }
  }
  const issues: GateIssue[] = [];
  if (review) {
    const references = [review.previousDecisionId, ...(review.additionalDecisionIds ?? [])];
    for (const id of references) {
      if (!ids.has(id)) issues.push({ code: 'undefined_reference', id });
      if (known.size || !review.mappings.length) affected.delete(id);
    }
  }
  for (const id of affected) issues.push({ code: 'policy_review_required', id });
  if (!review || issues.length || !changed.length) return issues;

  const mappings = new Map<string, Set<string>>();
  const invalid = new Set<string>();
  for (const { from, to } of review.mappings) {
    const id = targetId(from);
    const destinations = new Set(to.map(targetId));
    if (!known.has(id) || mappings.has(id) || to.some((target) => !after.has(targetId(target)))) {
      invalid.add(id);
    } else {
      mappings.set(id, destinations);
    }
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
    if (!destinations || missingDestination) invalid.add(id);
  }
  return [...invalid].map((id) => ({ code: 'policy_mapping_invalid', id }));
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
