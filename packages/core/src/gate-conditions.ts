import {
  allowsCombinedApproval,
  checkTailoringConstraints,
  evaluateRisk,
  compareTimestamps,
  isIsoDate,
  isRevisitAtDue,
  requirementsNeedingDefeaters,
  requiresAudit,
  requiresProof,
  type ApprovedTarget,
  type GateKind,
} from '@veridia/schema';
import type { GateIssue } from './gate-issue.ts';
import { checkAnswerHistory, recordedInputs } from './gate-inputs.ts';
import { checkFormalScope, checkPolicyReview, targetId, type PolicyHistory } from './policy-review.ts';
import { checkFeatureReferences, type decisionReferenceChecker, type FeatureInputs } from './requirement-lifecycle.ts';

export interface GatePlanEvaluation {
  readonly issues: readonly GateIssue[];
  readonly warnings: readonly GateIssue[];
  readonly formalTargets: readonly ApprovedTarget[];
  readonly auditRequired: boolean;
  readonly proofRequired: boolean;
  readonly combinedAllowed: boolean;
  readonly defeaterRequirements: readonly string[];
}

export interface PriorPlans {
  readonly policies: PolicyHistory;
  readonly missingPrerequisites: ReadonlySet<string>;
  readonly foreignSessions: ReadonlyMap<string, string | null>;
  readonly artifactDuplicates: ReturnType<typeof decisionReferenceChecker>['duplicates'];
  readonly duplicates: readonly GateIssue[];
}

export function assessArtifacts(
  current: Pick<FeatureInputs, 'questions' | 'incompleteness'>, at: number | string, decidedAt?: string,
) {
  const issues: GateIssue[] = [];
  const acceptedRequirements = new Set<string>();
  const acceptedDefeaters = new Set<string>();
  for (const question of current.questions) {
    if (question.status === 'open') issues.push({ code: 'open_question', id: question.id });
    else {
      for (const issue of checkAnswerHistory(question)) issues.push(issue);
    }
  }
  for (const entry of current.incompleteness) {
    if (entry.status === 'closed') continue;
    const { revisitAt } = entry;
    const decisionTime = typeof at === 'string' ? at : decidedAt;
    const expiry = isIsoDate(revisitAt) ? revisitAt + 'T00:00:00Z' : revisitAt;
    if ((typeof at === 'number' && isRevisitAtDue(revisitAt, at)) ||
        (decisionTime !== undefined && compareTimestamps(expiry, decisionTime) <= 0)) {
      issues.push({ code: 'revisit_at_due', id: entry.id });
    } else if (entry.status === 'approved') {
      if (entry.scope === 'plan') {
        entry.requirements?.forEach((id) => acceptedRequirements.add(id));
      } else {
        entry.defeaters?.forEach((id) => acceptedDefeaters.add(id));
      }
    }
  }
  return { issues, acceptedRequirements, acceptedDefeaters };
}

export function multipleModels(targets: readonly { readonly modelId: string }[]) {
  return new Set(targets.map(target => target.modelId)).size > 1;
}

type GateConditions = Omit<FeatureInputs, 'design'> & {
  readonly design: FeatureInputs['design'] | undefined;
  readonly hashes?: Readonly<Record<string, string>>;
  readonly gate: GateKind;
  readonly at: number | string;
  readonly decidedAt?: string;
};

export function assessGatePlan(input: GateConditions, history: PriorPlans): GatePlanEvaluation {
  const { evaluation, charterIssues, planWaivers, designWaivers } = inspectFeature(input, history);
  return { ...evaluation, issues: [...evaluation.issues, ...charterIssues, ...planWaivers, ...designWaivers] };
}

/** 資料集合の全件が必要な診断だけを、機能や個別資料から確定する診断と分けて返す。 */
export function inspectFeature(input: GateConditions, history?: PriorPlans) {
  const { gate, plan } = input;
  const { featureId, tailoring } = plan;
  const planOnly = gate === 'gate1' || !input.design;
  const { issues, charterIssues } = checkFeatureReferences(input, planOnly, history?.foreignSessions);
  const planWaivers: GateIssue[] = [];
  const designWaivers: GateIssue[] = [];
  const warnings: GateIssue[] = [];
  const formalTargets: ApprovedTarget[] = [];
  if (input.hashes && !recordedInputs(input.hashes, gate)) issues.push({ code: 'traceability_bypass', id: featureId });
  for (const issue of history?.artifactDuplicates(input) ?? []) issues.push(issue);
  for (const issue of history?.duplicates ?? []) issues.push(issue);
  if (plan.requirements.length === 0) {
    issues.push({ code: 'feature_retired', id: featureId });
    const evaluation: GatePlanEvaluation = {
      issues, warnings, formalTargets, auditRequired: false, proofRequired: false,
      combinedAllowed: false, defeaterRequirements: [],
    };
    return { evaluation, charterIssues, planWaivers, designWaivers };
  }

  const evidence = assessArtifacts(input, input.at, input.decidedAt);
  for (const issue of evidence.issues) issues.push(issue);

  const targets = plan.formalTargets ?? [];
  if (tailoring === 'formal-critical' && targets.length === 0) {
    issues.push({ code: 'formal_target_missing', id: featureId });
  }
  if (multipleModels(targets)) {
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
  if (history && gate !== 'gate2') {
    const duplicates = new Set(history.duplicates.map(issue => issue.id));
    const missing = new Set(history.missingPrerequisites);
    for (const issue of checkPolicyReview(plan, history.policies)) {
      if (issue.code === 'policy_review_required') missing.delete(issue.id!);
      if (issue.code !== 'duplicate_id' || !duplicates.delete(issue.id)) issues.push(issue);
    }
    for (const id of missing) issues.push({ code: 'policy_review_required', id });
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
      if (risk.impact === 5 && !evidence.acceptedRequirements.has(id)) {
        planWaivers.push({ code: 'light_brief_waiver_missing', id });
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
      if (resolution || evidence.acceptedDefeaters.has(id)) continue;
      const high = challengedIds.some((requirement) => defeaterRequirements.includes(requirement));
      (high ? designWaivers : warnings).push({ code: 'defeater_unresolved', id });
    }
  }
  const evaluation: GatePlanEvaluation = {
    issues, warnings, formalTargets, combinedAllowed, defeaterRequirements,
    auditRequired: requiresAudit(governance), proofRequired: requiresProof(governance),
  };
  return { evaluation, charterIssues, planWaivers, designWaivers };
}
