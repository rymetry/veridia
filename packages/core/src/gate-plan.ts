import {
  allowsCombinedApproval,
  checkTailoringConstraints,
  evaluateRisk,
  isRevisitAtDue,
  requirementsNeedingDefeaters,
  requiresAudit,
  requiresProof,
  type ApprovedTarget,
  type DecisionRecord,
  type GateKind,
} from '@veridia/schema';
import { decisionHistory, type PriorDecisions } from './decision-history.ts';
import type { GateIssue } from './gate-issue.ts';
import { checkAnswerHistory } from './gate-inputs.ts';
import { checkFormalScope, checkPolicyReview, targetId } from './policy-review.ts';
import { checkFeatureReferences, type FeatureInputs } from './requirement-lifecycle.ts';

export interface GatePlanInput extends FeatureInputs {
  readonly gate: GateKind;
  readonly decisionHistory?: readonly DecisionRecord[];
  readonly nowMs: number;
}

export interface GatePlanEvaluation {
  readonly issues: readonly GateIssue[];
  readonly warnings: readonly GateIssue[];
  readonly formalTargets: readonly ApprovedTarget[];
  readonly auditRequired: boolean;
  readonly proofRequired: boolean;
  readonly combinedAllowed: boolean;
  readonly defeaterRequirements: readonly string[];
}

export function checkGateTime(nowMs: number): void {
  if (!Number.isSafeInteger(nowMs)) throw new RangeError('基準時刻が不正です');
}

/** 質問・台帳・外部チャーターは対象機能とゲートで絞り込んだものを受け取る。 */
export function evaluateGatePlan(input: GatePlanInput): GatePlanEvaluation {
  checkGateTime(input.nowMs);
  return assessGatePlan(input, decisionHistory(input.decisionHistory ?? [], input).prior);
}

export function assessGatePlan(input: GatePlanInput, history: PriorDecisions): GatePlanEvaluation {
  const { gate, plan, questions, incompleteness, nowMs } = input;
  const { featureId, tailoring } = plan;
  const planOnly = gate === 'gate1';
  const issues = [...checkFeatureReferences(input, planOnly), ...history.duplicates];
  const warnings: GateIssue[] = [];
  if (plan.requirements.length === 0) {
    issues.push({ code: 'feature_retired', id: featureId });
    return {
      issues, warnings, formalTargets: [], auditRequired: false, proofRequired: false,
      combinedAllowed: false, defeaterRequirements: [],
    };
  }

  for (const question of questions) {
    if (question.status === 'open') issues.push({ code: 'open_question', id: question.id });
    else issues.push(...checkAnswerHistory(question));
  }
  const acceptedRequirements = new Set<string>();
  const acceptedDefeaters = new Set<string>();
  for (const entry of incompleteness) {
    if (entry.status === 'closed') continue;
    if (isRevisitAtDue(entry.revisitAt, nowMs)) {
      issues.push({ code: 'revisit_at_due', id: entry.id });
    } else if (entry.status === 'approved') {
      if (entry.scope === 'plan') {
        entry.requirements?.forEach((id) => acceptedRequirements.add(id));
      } else {
        entry.defeaters?.forEach((id) => acceptedDefeaters.add(id));
      }
    }
  }

  const targets = plan.formalTargets ?? [];
  const formalTargets: ApprovedTarget[] = [];
  if (tailoring === 'formal-critical' && targets.length === 0) {
    issues.push({ code: 'formal_target_missing', id: featureId });
  }
  if (new Set(targets.map((target) => target.modelId)).size > 1) {
    issues.push({ code: 'multiple_formal_models', id: featureId });
  }
  for (const target of targets) {
    if (target.policy) formalTargets.push({ ...target, policy: target.policy });
    else issues.push({ code: 'formal_policy_missing', id: targetId(target) });
  }
  const covered = new Set(targets.flatMap((target) => target.requirements));
  const requirements = plan.requirements.map(({ id, risk, allocation, source }) => {
    const { impact, probability, probabilityRationale } = risk;
    if (impact === 5 && probability === 1 && !probabilityRationale) {
      issues.push({ code: 'probability_rationale_missing', id });
    }
    const formal = allocation?.formalZ3Mr === true;
    if (formal !== covered.has(id)) {
      issues.push({ code: formal ? 'formal_target_missing' : 'formal_allocation_mismatch', id });
    }
    if (!source?.ref || !source.version || !source.text) {
      (formal || covered.has(id) ? issues : warnings).push({ code: 'source_incomplete', id });
    }
    const result = evaluateRisk(impact, probability, risk.level ?? risk.effectiveLevel);
    if (!result.ok) issues.push({ code: 'risk_level_below_computed', id });
    return { id, level: result.ok ? result.value.effectiveLevel : result.computedLevel };
  });
  if (gate !== 'gate2') {
    for (const issue of checkPolicyReview(plan, history.policies)) {
      if (issue.code !== 'duplicate_id' || !history.duplicates.some(({ id }) => id === issue.id)) issues.push(issue);
    }
  }

  const design = planOnly ? undefined : input.design;
  const designModes = design?.designModes?.map((mode) => mode.mode) ?? [];
  const governance = { gate, tailoring, requirements, designModes };
  const combinedAllowed = allowsCombinedApproval(governance);
  const defeaterRequirements = requirementsNeedingDefeaters(governance);
  if (gate === 'gate1+2' && !combinedAllowed) {
    issues.push({ code: 'combined_not_allowed', id: featureId });
  }
  const violations = checkTailoringConstraints(governance);
  for (const code of violations) {
    if (!planOnly || code !== 'required_design_mode_missing') issues.push({ code, id: featureId });
  }
  if (tailoring === 'light-brief' && !violations.length &&
      requirements.some((r) => r.level === 'Medium')) {
    if (!plan.lightBrief) {
      issues.push({ code: 'light_brief_missing', id: featureId });
    } else {
      const documented = new Set(plan.lightBrief.requirements);
      for (const { id, level } of requirements) {
        if (level === 'Medium' && !documented.has(id)) issues.push({ code: 'light_brief_target_missing', id });
      }
    }
    for (const { id, risk } of plan.requirements) {
      if (risk.impact === 5 && !acceptedRequirements.has(id)) {
        issues.push({ code: 'light_brief_waiver_missing', id });
      }
    }
  }
  if (design) {
    for (const issue of checkFormalScope(plan, design)) issues.push(issue);
    const defeaters = design.defeaters ?? [];
    const challenged = new Set(defeaters.flatMap((defeater) => defeater.requirements));
    for (const id of defeaterRequirements) {
      if (!challenged.has(id)) issues.push({ code: 'defeater_missing', id });
    }
    for (const { id, requirements: challengedIds, resolution } of defeaters) {
      if (resolution || acceptedDefeaters.has(id)) continue;
      const high = challengedIds.some((requirement) => defeaterRequirements.includes(requirement));
      (high ? issues : warnings).push({ code: 'defeater_unresolved', id });
    }
  }
  return {
    issues, warnings, formalTargets, combinedAllowed, defeaterRequirements,
    auditRequired: requiresAudit(governance), proofRequired: requiresProof(governance),
  };
}
