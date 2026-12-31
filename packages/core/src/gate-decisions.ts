import {
  compareTimestamps,
  type DecisionAudit,
  type DecisionRecord,
  type GateKind,
  type ProofIdentity,
} from '@veridia/schema';
import type { GateDecisionValidity } from './check-workspace.ts';
import { canonicalJson, selectGateInputs, type GateInputs } from './gate-inputs.ts';
import { evaluateGatePlan, type GateIssue } from './gate-plan.ts';
import { reviewWatchPaths, type WatchSnapshot } from './watch-paths.ts';

export interface GateSnapshot extends GateInputs {
  readonly decisions: readonly DecisionRecord[];
  readonly watch: WatchSnapshot;
  readonly proof?: ProofIdentity;
}

export interface GateResult {
  readonly validity: GateDecisionValidity;
  readonly decision?: DecisionRecord;
  readonly issues: readonly GateIssue[];
}

function history(snapshot: GateSnapshot) {
  return snapshot.decisions
    .filter((item) => item.feature === snapshot.feature.plan.featureId)
    .sort((a, b) => compareTimestamps(b.decidedAt, a.decidedAt));
}

function previousApprovals(records: readonly DecisionRecord[], slot: 'gate1' | 'gate2') {
  const approvals = records.filter((d) =>
    d.outcome === 'approved' && (d.gate === slot || d.gate === 'gate1+2'));
  return approvals.filter((d) => compareTimestamps(d.decidedAt, approvals[0]!.decidedAt) === 0);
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
  const previousPlans = previousApprovals(prior, 'gate1');
  const evaluation = evaluateGatePlan({
    plan, design, gate, nowMs, previousPlans,
    questions: questions.map((q) => q.value),
    incompleteness: incompleteness.map((inc) => inc.value),
    charters: charters.map((charter) => charter.value),
  });
  const issues = [...evaluation.issues];
  if (audit) {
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

  const watch = gate === 'gate1' ? undefined
    : reviewWatchPaths(snapshot.watch, plan.watchPaths, previousApprovals(prior, 'gate2'), saved);
  if (watch && !watch.ok) issues.push({ code: watch.reason });
  return { ...selected, ...evaluation, issues, audit, proof, watch, previousPlans };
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
    return { validity: 'invalid', decision, issues: [{ code: 'rejected' }] };
  }

  const prior = records.filter((d) => compareTimestamps(d.decidedAt, decidedAt) < 0);
  const review = assess(snapshot, gate, nowMs, prior, audit, decision === candidate ? undefined : decision);
  const { issues, watch, proof, formalTargets, inputHashes } = review;
  if (canonicalJson(decision.inputHashes) !== canonicalJson(inputHashes)) {
    issues.push({ code: 'inputs_changed' });
  }
  if (gate !== 'gate2' && canonicalJson(decision.formalTargets) !== canonicalJson(formalTargets)) {
    issues.push({ code: 'policy_snapshot_mismatch' });
  }
  if (watch?.ok && canonicalJson(decision.baseline) !== canonicalJson(watch.baseline)) {
    issues.push({ code: 'baseline_changed' });
  }
  if (proof.status === 'valid' && canonicalJson(decision.proof) !== canonicalJson(proof)) {
    issues.push({ code: 'proof_changed' });
  }
  return { validity: issues.length ? 'stale' : 'valid', decision, issues };
}

function prerequisite(plan: GateResult): string | undefined {
  return plan.validity === 'valid' && plan.decision?.gate === 'gate1' ? plan.decision.id : undefined;
}

function evaluate(snapshot: GateSnapshot, nowMs: number, candidate?: DecisionRecord) {
  const records = history(snapshot);
  const gate1 = latest(snapshot, nowMs, records, 'gate1', candidate);
  const design = latest(snapshot, nowMs, records, 'gate2', candidate);
  const { decision } = design;
  const issues = [...design.issues];
  if (decision?.outcome === 'approved') {
    if (decision.gate === 'gate1+2') {
      if (gate1.decision !== decision) {
        issues.push({ code: 'prerequisite_changed' });
      }
    } else {
      const id = decision.prerequisiteDecisionId;
      if (!records.some((item) => item.id === id)) issues.push({ code: 'undefined_reference', id });
      if (!id || id !== prerequisite(gate1) ||
          compareTimestamps(gate1.decision!.decidedAt, decision.decidedAt) > 0) {
        issues.push({ code: 'prerequisite_changed' });
      }
    }
  }
  const gate2: GateResult = issues.length && decision?.outcome === 'approved'
    ? { ...design, validity: 'stale', issues } : design;
  return { gate1, gate2 };
}

export function evaluateGateDecisions(snapshot: GateSnapshot, nowMs: number) {
  return evaluate(snapshot, nowMs);
}

export function evaluateGateCandidate(
  snapshot: GateSnapshot,
  nowMs: number,
  candidate: DecisionRecord,
): GateResult {
  if (candidate.feature !== snapshot.feature.plan.featureId) {
    return { validity: 'invalid', issues: [{ code: 'foreign_reference', id: candidate.feature }] };
  }
  const { gate1, gate2 } = evaluate(
    { ...snapshot, decisions: [...snapshot.decisions, candidate] }, nowMs, candidate,
  );
  const result = candidate.gate === 'gate1' ? gate1 : gate2;
  if (result.decision && result.decision !== candidate) {
    return { validity: 'invalid', issues: [{ code: 'decision_superseded' }] };
  }
  return result;
}

export function reviewGate(
  snapshot: GateSnapshot,
  nowMs: number,
  gate: GateKind,
  audit?: DecisionAudit,
) {
  const records = history(snapshot);
  const review = assess(snapshot, gate, nowMs, records, audit);
  const prerequisiteDecisionId = gate === 'gate2'
    ? prerequisite(latest(snapshot, nowMs, records, 'gate1')) : undefined;
  if (gate === 'gate2' && !prerequisiteDecisionId) {
    review.issues.push({ code: 'gate1_required' });
  }
  return {
    ...review, prerequisiteDecisionId,
    plan: snapshot.feature.plan,
    design: gate === 'gate1' ? undefined : snapshot.feature.design,
  };
}
