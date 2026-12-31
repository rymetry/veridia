import {
  compareTimestamps,
  parseDecisionAudit,
  type DecisionAudit,
  type DecisionRecord,
  type GateKind,
  type ProofIdentity,
} from '@veridia/schema';
import type { GateDecisionValidity } from './check-workspace.ts';
import { canonicalJson, selectGateInputs, type GateInputs, type SelectedGateInputs } from './gate-inputs.ts';
import type { GateIssue } from './gate-issue.ts';
import { assessGatePlan, checkGateTime, type GatePlanEvaluation } from './gate-plan.ts';
import { policyHistory } from './policy-review.ts';
import { checkDecisionReferences } from './requirement-lifecycle.ts';
import { reviewWatchPaths, type WatchSnapshot, type WatchReview } from './watch-paths.ts';

export interface GateSnapshot extends GateInputs {
  readonly decisions: readonly DecisionRecord[];
  readonly watch: WatchSnapshot;
  readonly proof?: ProofIdentity;
}

export type MonitoringIssue = 'drift' | 'unknown' | 'reconfirmation_required';

export interface GateResult {
  readonly monitoring?: MonitoringIssue;
  readonly validity: GateDecisionValidity;
  readonly decision?: DecisionRecord;
  readonly issues: readonly GateIssue[];
}

export interface GateDecisions {
  readonly gate1: GateResult;
  readonly gate2: GateResult;
}

export interface GateReview extends SelectedGateInputs, GatePlanEvaluation {
  readonly plan: GateInputs['feature']['plan'];
  readonly design: GateInputs['feature']['design'] | undefined;
  readonly previousPlans: readonly DecisionRecord[];
  readonly audit: DecisionAudit | undefined;
  readonly proof: ProofIdentity;
  readonly watch: WatchReview | undefined;
  readonly prerequisiteDecisionId: string | undefined;
}

function history(snapshot: GateSnapshot) {
  return snapshot.decisions
    .filter((item) => item.feature === snapshot.feature.plan.featureId)
    .sort((a, b) => compareTimestamps(b.decidedAt, a.decidedAt));
}

function assess(
  snapshot: GateSnapshot,
  gate: GateKind,
  nowMs: number,
  prior: readonly DecisionRecord[],
  audit?: DecisionAudit,
  saved?: DecisionRecord,
) {
  const { plan, design } = snapshot.feature;
  const selected = selectGateInputs(snapshot, gate);
  const { inputHashes, questions, incompleteness, charters } = selected;
  const policies = policyHistory(prior, plan.featureId);
  const evaluation = assessGatePlan({
    plan, design, gate, nowMs,
    questions: questions.map((q) => q.value),
    incompleteness: incompleteness.map((inc) => inc.value),
    charters: charters.map((charter) => charter.value),
  }, policies);
  const issues = [...evaluation.issues];
  if (audit !== undefined && !parseDecisionAudit(audit).ok) {
    issues.push({ code: 'audit_invalid' });
  } else if (audit) {
    if (canonicalJson(audit.inputHashes) !== canonicalJson(inputHashes)) {
      issues.push({ code: 'audit_inputs_changed' });
    }
    if (audit.unresolvedFindings.P0 || audit.unresolvedFindings.P1) {
      issues.push({ code: 'audit_findings' });
    }
  } else if (evaluation.auditRequired) {
    issues.push({ code: 'audit_missing' });
  }
  const proof: ProofIdentity = evaluation.proofRequired
    ? snapshot.proof ?? { status: 'disconnected' }
    : { status: 'not_required' };
  if (evaluation.proofRequired && proof.status !== 'valid') issues.push({ code: 'proof_required' });

  const watch = gate === 'gate1' ? undefined : reviewWatchPaths(
    snapshot.watch, plan.watchPaths,
    prior.filter((d) => d.outcome === 'approved' && d.gate !== 'gate1'), saved,
  );
  return { ...selected, ...evaluation, issues, audit, proof, watch, previousPlans: policies.previousPlans };
}

function latest(
  snapshot: GateSnapshot,
  nowMs: number,
  records: readonly DecisionRecord[],
  slot: 'gate1' | 'gate2',
  candidate?: DecisionRecord,
): GateResult {
  const applicable = records.filter((d) => d.gate === slot || d.gate === 'gate1+2');
  const [decision] = applicable;
  if (!decision) return { validity: 'none', issues: [] };
  const { decidedAt, gate, audit } = decision;
  const simultaneous = gate === 'gate1+2' ? records : applicable;
  if (simultaneous.some((other) =>
    other !== decision && compareTimestamps(decidedAt, other.decidedAt) === 0
  )) {
    return { validity: 'invalid', issues: [{ code: 'decision_conflict' }] };
  }
  if (decision.outcome === 'rejected') {
    return { validity: 'invalid', decision, issues: [{ code: 'rejected' }, ...checkDecisionReferences(decision, snapshot)] };
  }

  const prior = records.filter((d) => compareTimestamps(d.decidedAt, decidedAt) < 0);
  const review = assess(snapshot, gate, nowMs, prior, audit, decision === candidate ? undefined : decision);
  const { issues, watch, proof, formalTargets, inputHashes } = review;
  if (canonicalJson(decision.inputHashes) !== canonicalJson(inputHashes)) {
    issues.push({ code: 'inputs_changed' });
  }
  for (const reference of checkDecisionReferences(decision, snapshot)) issues.push(reference);
  if (gate !== 'gate2' &&
      canonicalJson([decision.formalTargets, decision.policyReview]) !==
        canonicalJson([formalTargets, snapshot.feature.plan.policyReview])) {
    issues.push({ code: 'policy_snapshot_mismatch' });
  }
  if ((decision.proof !== undefined || proof.status === 'valid') &&
      canonicalJson([decision.proof]) !== canonicalJson([proof])) {
    issues.push({ code: 'proof_changed' });
  }

  // 一括でもコードの再確認は設計側だけに課す。入力の失効と併発した場合も両方を返す。
  if (slot === 'gate2' && watch) {
    const validity = issues.length ? 'stale' : 'unverified';
    if (!watch.ok) {
      return { validity, decision, monitoring: 'unknown', issues: [...issues, { code: watch.reason }] };
    }
    const baseline = decision.baseline;
    const { digest, ...scope } = watch.baseline;
    if (baseline && 'currentPaths' in baseline) {
      const { digest: recorded, ...original } = baseline;
      if (canonicalJson(original) === canonicalJson(scope)) {
        if (recorded !== digest) {
          return { validity, decision, monitoring: 'drift', issues: [...issues, { code: 'baseline_changed' }] };
        }
        return { validity: issues.length ? 'stale' : 'valid', decision, issues };
      }
    }
    return { validity, decision, monitoring: 'reconfirmation_required', issues: [...issues, { code: 'baseline_changed' }] };
  }
  return { validity: issues.length ? 'stale' : 'valid', decision, issues };
}

function prerequisite(plan: GateResult): DecisionRecord | undefined {
  return plan.validity === 'valid' && plan.decision?.gate === 'gate1' ? plan.decision : undefined;
}

function evaluate(snapshot: GateSnapshot, nowMs: number, candidate?: DecisionRecord) {
  const records = history(snapshot);
  const gate1 = latest(snapshot, nowMs, records, 'gate1', candidate);
  const result = latest(snapshot, nowMs, records, 'gate2', candidate);
  const { decision } = result;
  const issues = [...result.issues];
  if (decision?.outcome === 'approved') {
    if (decision.gate === 'gate1+2') {
      if (gate1.decision !== decision) {
        issues.push({ code: 'prerequisite_changed' });
      }
    } else {
      const id = decision.prerequisiteDecisionId;
      const plan = prerequisite(gate1);
      if (id && !records.some((item) => item.id === id)) issues.push({ code: 'undefined_reference', id });
      if (!plan || id !== plan.id || compareTimestamps(plan.decidedAt, decision.decidedAt) > 0) {
        issues.push({ code: 'prerequisite_changed' });
      }
    }
  }
  const gate2: GateResult = issues.length > result.issues.length
    ? { ...result, validity: 'stale', issues } : result;
  return { gate1, gate2 };
}

export function evaluateGateDecisions(snapshot: GateSnapshot, nowMs: number): GateDecisions {
  checkGateTime(nowMs);
  return evaluate(snapshot, nowMs);
}

export function evaluateGateCandidate(
  snapshot: GateSnapshot,
  nowMs: number,
  candidate: DecisionRecord,
): GateResult {
  checkGateTime(nowMs);
  if (candidate.feature !== snapshot.feature.plan.featureId) {
    return { validity: 'invalid', issues: [{ code: 'foreign_reference', id: candidate.feature }] };
  }
  const { gate1, gate2 } = evaluate(
    { ...snapshot, decisions: [...snapshot.decisions, candidate] }, nowMs, candidate,
  );
  const result = candidate.gate === 'gate1' ? gate1 : gate2;
  if (candidate.gate === 'gate1+2' && !gate1.decision) return gate1;
  if (result.decision && (result.decision !== candidate ||
      (candidate.gate === 'gate1+2' && gate1.decision !== candidate))) {
    return { validity: 'invalid', issues: [{ code: 'decision_superseded' }] };
  }
  return result;
}

export function reviewGate(
  snapshot: GateSnapshot,
  nowMs: number,
  gate: GateKind,
  audit?: DecisionAudit,
): GateReview {
  checkGateTime(nowMs);
  const records = history(snapshot);
  const review = assess(snapshot, gate, nowMs, records, audit);
  if (review.watch && !review.watch.ok) review.issues.push({ code: review.watch.reason });
  const prerequisiteDecisionId = gate === 'gate2'
    ? prerequisite(latest(snapshot, nowMs, records, 'gate1'))?.id : undefined;
  if (gate === 'gate2' && !prerequisiteDecisionId) {
    review.issues.push({ code: 'gate1_required' });
  }
  return {
    ...review, prerequisiteDecisionId,
    plan: snapshot.feature.plan,
    design: gate === 'gate1' ? undefined : snapshot.feature.design,
  };
}
