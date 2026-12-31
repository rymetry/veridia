import {
  isValidDecisionIdForGate, normalizeId, parseDecisionAudit, requiresAudit, requiresProof,
  type DecisionAudit, type DecisionRecord, type FeaturePlan,
} from '@veridia/schema';
import { decisionRounds } from './decision-rounds.ts';
import { canonicalJson, planHash, sha256, type GateInputs } from './gate-inputs.ts';
import type { GateIssue } from './gate-issue.ts';
import { advancePolicy, emptyPolicyHistory, type PolicyHistory } from './policy-review.ts';
import { decisionReferenceChecker, type FeatureInputs } from './requirement-lifecycle.ts';
import { advanceWatch, emptyWatchHistory, type WatchHistory } from './watch-paths.ts';

export interface PriorDecisions {
  readonly policies: PolicyHistory;
  readonly duplicates: readonly GateIssue[];
  readonly watch: WatchHistory;
}

export type Slot =
  | { readonly conflict: true; readonly decidedAt: string }
  | {
      readonly conflict: false;
      readonly decision: DecisionRecord;
      readonly prior: PriorDecisions;
      readonly references: readonly GateIssue[];
      readonly audit: ReturnType<typeof readAudit>;
      readonly eligible: boolean;
    };

export function readAudit(raw: DecisionAudit | undefined, hashes: DecisionRecord['inputHashes']) {
  const issues: GateIssue[] = [];
  let audit: DecisionAudit | undefined;
  if (raw !== undefined) {
    const result = parseDecisionAudit(raw);
    if (!result.ok) issues.push({ code: 'audit_invalid' });
    else {
      audit = result.value;
      if (canonicalJson(audit.inputHashes) !== canonicalJson(hashes)) issues.push({ code: 'audit_inputs_changed' });
      if (audit.unresolvedFindings.P0 || audit.unresolvedFindings.P1) issues.push({ code: 'audit_findings' });
    }
  }
  return { audit, issues };
}

export function policyMatches(record: DecisionRecord, plan: FeaturePlan) {
  return canonicalJson([record.formalTargets, record.policyReview]) ===
    canonicalJson([plan.formalTargets ?? [], plan.policyReview]);
}

function decisionIndex(records: readonly DecisionRecord[], featureId: string) {
  const index = new Map<string, DecisionRecord | null>();
  for (const record of records) {
    const key = normalizeId(record.id);
    index.set(key, index.has(key) ? null : record);
  }
  function resolvePlan(id: string, individual = false): DecisionRecord | GateIssue {
    const target = index.get(normalizeId(id));
    if (target === null) return { code: 'duplicate_id', id };
    if (!isValidDecisionIdForGate(id, 'gate1') && (individual || !isValidDecisionIdForGate(id, 'gate1+2'))) {
      return { code: 'traceability_bypass', id };
    }
    if (target?.id !== id) return { code: 'undefined_reference', id };
    if (!isValidDecisionIdForGate(id, target.gate)) return { code: 'traceability_bypass', id };
    if (target.feature !== featureId) return { code: 'foreign_reference', id };
    return target;
  }
  return { index, resolvePlan };
}

function historicalEvidence(input: FeatureInputs, file?: GateInputs['feature']) {
  const { plan, design } = input;
  const planDigest = planHash(plan);
  const fileDigest = file && sha256(file.bytes);
  const requirements = plan.requirements.map(({ id, risk }) => ({ id, level: risk.effectiveLevel }));
  const designModes = design.designModes?.map(({ mode }) => mode) ?? [];

  return (record: DecisionRecord) => {
    const { gate, inputHashes, formalTargets, proof } = record;
    const matchesCurrentInput = gate === 'gate1'
      ? file ? inputHashes[file.path + '#plan'] === planDigest
        : Object.entries(inputHashes).some(([key, digest]) => key.endsWith('#plan') && digest === planDigest)
      : file && inputHashes[file.path] === fileDigest;
    if (matchesCurrentInput) {
      if (gate !== 'gate2' && !policyMatches(record, plan)) return false;
      if (!record.audit && requiresAudit({ gate, tailoring: plan.tailoring, requirements })) return false;
    }
    const status = proof?.status;
    if (status === 'incomplete' || status === 'disconnected') return false;
    if (gate === 'gate1+2' && formalTargets?.length) return status === 'valid';
    if (matchesCurrentInput) {
      return requiresProof({ gate, tailoring: plan.tailoring, designModes }) === (status === 'valid');
    }
    return gate === 'gate2' || status !== 'valid';
  };
}

export function decisionHistory(
  records: readonly DecisionRecord[], input: FeatureInputs, file?: GateInputs['feature'],
) {
  const { featureId } = input.plan;
  const { index, resolvePlan } = decisionIndex(records, featureId);
  const references = decisionReferenceChecker(input);
  const consistent = historicalEvidence(input, file);
  const related = records.filter((record) => record.feature === featureId);
  let gate1: Slot | undefined;
  let gate2: Slot | undefined;
  const duplicates = [...new Set(related.map((d) => d.id))]
    .filter((id) => index.get(normalizeId(id)) === null).sort()
    .map((id) => ({ code: 'duplicate_id' as const, id }));
  let prior: PriorDecisions = { policies: emptyPolicyHistory(resolvePlan), watch: emptyWatchHistory(), duplicates };
  let appliedPlan: DecisionRecord | undefined;

  function resolve(round: DecisionRecord[], conflict: boolean): Slot {
    const decision = round[0]!;
    if (conflict) return { conflict: true, decidedAt: decision.decidedAt };
    const { prerequisiteDecisionId } = decision;
    const issues = references(decision);
    if (decision.outcome === 'rejected') issues.push(...duplicates);
    if (prerequisiteDecisionId !== undefined) {
      const target = resolvePlan(prerequisiteDecisionId, true);
      if ('code' in target && !duplicates.some(({ id }) => id === prerequisiteDecisionId)) issues.push(target);
    }
    const audit = readAudit(decision.audit, decision.inputHashes);
    const eligible = !duplicates.length && !issues.length && !audit.issues.length && consistent(decision);
    return { conflict, decision, prior, references: issues, audit, eligible };
  }

  for (const round of decisionRounds(related)) {
    round.sort((a, b) => Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)));
    const plans = round.filter((d) => d.gate !== 'gate2');
    const designs = round.filter((d) => d.gate !== 'gate1');
    const joint = round.some((d) => d.gate === 'gate1+2');
    let { policies, watch } = prior;
    if (plans.length) {
      gate1 = resolve(plans, (joint ? round : plans).length > 1);
      const transition = advancePolicy(policies, plans.filter(approved), gate1.conflict || !gate1.eligible);
      policies = transition.policies;
      appliedPlan = transition.applied ? plans[0] : undefined;
    }
    if (designs.length) {
      gate2 = joint ? gate1! : resolve(designs, designs.length > 1);
      const blocked = gate2.conflict || !gate2.eligible || (joint ? !appliedPlan
        : appliedPlan?.gate !== 'gate1' || appliedPlan.id !== gate2.decision.prerequisiteDecisionId);
      watch = advanceWatch(watch, designs.filter(approved), blocked);
    }
    prior = { policies, watch, duplicates };
  }
  return { gate1, gate2, prior };
}

function approved(record: DecisionRecord) {
  return record.outcome === 'approved';
}
