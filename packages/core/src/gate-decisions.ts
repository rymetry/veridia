import {
  compareTimestamps, normalizeId,
  type DecisionAudit,
  type DecisionRecord,
  type GateKind,
  type ProofIdentity,
} from '@veridia/schema';
import {
  canonicalJson, covers, filePaths, readGateInputs, recordedInputs, selectSnapshotInputs, sha256,
  type GateInputs, type SelectedGateInputs, type UnparsedSource,
} from './gate-inputs.ts';
import type { GateDecisionValidity, GateIssue } from './gate-issue.ts';
import { checkGateTime } from './gate-plan.ts';
import { assessGatePlan, type GatePlanEvaluation } from './gate-conditions.ts';
import { decisionHistory, featureInputs, policyMatches, readAudit, type PriorDecisions, type Slot } from './decision-history.ts';
import { managedPathKey } from './managed-path.ts';
import { policyDecisionIds } from './policy-review.ts';
import { checkMonitoring, reviewWatch, type MonitoringResult, type WatchSnapshot, type WatchReview } from './watch-paths.ts';

/** 決裁には parseDecision の戻り値を使う。配列の要素を含め、判定中に値が変わらない入力を渡す。 */
export interface GateSnapshot extends GateInputs {
  readonly decisions: readonly DecisionRecord[];
  readonly watch: WatchSnapshot;
  readonly proof?: ProofIdentity;
}

export interface GateResult {
  readonly monitoring?: MonitoringResult;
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

function readGate(input: GateSnapshot) {
  const { decisions, watch, proof } = input;
  const pathOf = filePaths();
  return { ...readGateInputs(input, pathOf), decisions, watch, proof, pathOf };
}

type PreparedGate = ReturnType<typeof readGate>;

export function unreadSources({ feature, unparsed = [] }: GateInputs, gate: GateKind) {
  return unparsed.filter(({ path, category, ownerFeatureId, scope }) => {
    if (ownerFeatureId && ownerFeatureId !== feature.plan.featureId) return false;
    if (category === 'features') return covers(managedPathKey(path), managedPathKey(feature.path));
    return gate !== 'gate1' || (category !== 'exploratory' && !(ownerFeatureId && scope === 'design'));
  });
}

type Category = UnparsedSource['category'];

function possibleResolutionSource({ code, id }: GateIssue): Category | undefined {
  if (code === 'policy_review_required' || code === 'policy_mapping_invalid') return 'decisions';
  if (code === 'light_brief_waiver_missing' || code === 'defeater_unresolved') return 'incompleteness';
  if (code !== 'undefined_reference') return;
  return id?.startsWith('GATE') ? 'decisions' : id?.startsWith('SES-') ? 'exploratory' : undefined;
}

function unreadCategories(snapshot: GateSnapshot, gate: GateKind) {
  return new Set<Category | undefined>(unreadSources(snapshot, gate).map(({ category }) => category));
}

export function decisionsUnread(snapshot: GateInputs) {
  return unreadSources(snapshot, 'gate2').some(({ category }) => category === 'decisions');
}

function history(snapshot: GateSnapshot) {
  return decisionHistory(snapshot.decisions, featureInputs(snapshot), snapshot);
}

function assess(
  snapshot: GateSnapshot,
  gate: GateKind,
  nowMs: number,
  prior: PriorDecisions,
  evidence: ReturnType<typeof readAudit>,
  selected: SelectedGateInputs,
  decidedAt?: string,
) {
  const { plan, design } = snapshot.feature;
  const { questions, incompleteness, charters } = selected;
  const evaluation = assessGatePlan({
    plan, design, gate, at: nowMs, decidedAt, hashes: selected.inputHashes,
    questions: questions.map((q) => q.value),
    incompleteness: incompleteness.map((inc) => inc.value),
    charters: charters.map((charter) => charter.value),
  }, prior);
  const issues = [...evaluation.issues, ...evidence.issues];
  const { audit } = evidence;
  if (!audit && !evidence.issues.length && evaluation.auditRequired) issues.push({ code: 'audit_missing' });
  const proof: ProofIdentity = evaluation.proofRequired
    ? snapshot.proof ?? { status: 'disconnected' }
    : { status: 'not_required' };
  if (evaluation.proofRequired && proof.status !== 'valid') issues.push({ code: 'proof_required' });
  return { ...selected, ...evaluation, issues, audit, proof };
}

function withReferences(
  assessed: readonly GateIssue[], slot: Extract<Slot, { conflict: false }>,
  reviewed?: DecisionRecord['policyReview'],
) {
  const { artifacts, duplicateDocuments, policy, prerequisite } = slot.references;
  // 質問と台帳だけは定義の代表表記を使うため、決裁で参照したものは各参照の診断に置き換える。
  const issues = assessed.filter(({ code, id }) => code !== 'duplicate_id' || !duplicateDocuments.has(normalizeId(id!)));
  const key = ({ code, id }: GateIssue) => JSON.stringify([code, id]);
  const reported = new Set(issues.map(key));
  for (const issue of artifacts) {
    if (issue.code !== 'duplicate_id' || !reported.delete(key(issue))) issues.push(issue);
  }
  // 決裁 ID の重複は定義から一度だけまとめる。計画の別欄で報告した参照とは相殺しない。
  const duplicates = new Set(slot.prior.duplicates.map(issue => issue.id));
  function append(issue: GateIssue) {
    if (issue.code !== 'duplicate_id' || !duplicates.delete(issue.id)) issues.push(issue);
  }
  if (policy) {
    const ids = reviewed && policyDecisionIds(reviewed);
    ids?.forEach(id => duplicates.delete(id));
    for (const [position, issue] of policy.references) {
      if (ids?.[position] !== issue.id) append(issue);
    }
    for (const issue of policy.issues) {
      if (!reported.has(key(issue))) issues.push(issue);
    }
  }
  if (prerequisite) append(prerequisite);
  return issues;
}

function combinedPlanInputsChanged(
  snapshot: GateSnapshot, current: SelectedGateInputs['inputHashes'],
  previous: DecisionRecord['inputHashes'],
) {
  // 一括承認は計画だけの版を持たない。未読のチャーターや設計専用の追加はここでは比較しない。
  const { path, bytes } = snapshot.feature;
  if (previous[path] !== sha256(bytes)) return true;
  for (const [key, value] of Object.entries(current)) {
    if (key !== path + '#plan' && previous[key] !== value) return true;
  }
  const recorded = recordedInputs(previous, 'gate1+2');
  if (!recorded) return true;
  // 過去の入力に限り、所属や scope が変わっても同じパスの生バイトで失効を確定できる。
  const files = new Map([...snapshot.questions, ...snapshot.incompleteness].map(file => [file.path, file.bytes]));
  const unparsed = new Map(snapshot.unparsed?.map(file => [file.path, file.sha256]));
  for (const [key, digest] of [...recorded.questions, ...recorded.incompleteness]) {
    const bytes = files.get(key);
    if ((bytes ? sha256(bytes) : unparsed.get(key) ?? current[key]) !== digest) return true;
  }
  return false;
}

export function compareDecisionInputs(
  snapshot: GateSnapshot, gate: GateKind, current: SelectedGateInputs['inputHashes'], decision: DecisionRecord,
) {
  const partial = gate === 'gate1' && decision.gate === 'gate1+2';
  const inputsAssumingUnreadUnchanged = { ...current };
  let complete = !partial;
  for (const { path, sha256, category, ownerFeatureId, scope } of unreadSources(snapshot, gate)) {
    complete = false;
    if (category === 'decisions') continue;
    if (sha256 === undefined) {
      for (const [key, digest] of Object.entries(decision.inputHashes)) {
        if (covers(path, key) && !Object.hasOwn(inputsAssumingUnreadUnchanged, key)) inputsAssumingUnreadUnchanged[key] = digest;
      }
      continue;
    }
    const knownAddition = ownerFeatureId && (gate !== 'gate1' || scope === 'plan');
    if (Object.hasOwn(decision.inputHashes, path) || knownAddition) {
      inputsAssumingUnreadUnchanged[path] = sha256;
    }
  }
  const changed = partial
    ? combinedPlanInputsChanged(snapshot, inputsAssumingUnreadUnchanged, decision.inputHashes)
    : canonicalJson(decision.inputHashes) !== canonicalJson(inputsAssumingUnreadUnchanged);
  return changed ? 'changed' : complete ? 'match' : 'unverified';
}

function latest(
  snapshot: PreparedGate, nowMs: number, slot: Slot | undefined,
  scope: 'gate1' | 'gate2' | 'plan', candidate?: DecisionRecord,
): GateResult {
  if (!slot) return { validity: decisionsUnread(snapshot) ? 'unverified' : 'none', issues: [] };
  if (slot.conflict) return { validity: 'invalid', issues: [{ code: 'decision_conflict' }] };
  const { prior, decision } = slot;
  const partial = scope === 'plan' && decision.gate === 'gate1+2';
  const gate = partial ? 'gate1' : decision.gate;
  const unread = unreadCategories(snapshot, gate);
  const confirmed = (issues: GateIssue[]) => issues.filter(issue => !unread.has(possibleResolutionSource(issue)));
  if (decision.outcome === 'rejected') {
    const issues = confirmed(withReferences([{ code: 'rejected' }, ...prior.duplicates], slot));
    return { validity: 'invalid', decision, issues };
  }
  const selected = selectSnapshotInputs(snapshot, gate);
  const { issues: assessed, proof, audit } = assess(snapshot, gate, nowMs, prior, slot.audit, selected, decision.decidedAt);
  const inputs = compareDecisionInputs(snapshot, gate, selected.inputHashes, decision);
  if (inputs === 'changed') {
    if (audit && !assessed.some(({ code }) => code === 'audit_inputs_changed')) assessed.push({ code: 'audit_inputs_changed' });
    assessed.push({ code: 'inputs_changed' });
  }
  const { plan } = snapshot.feature;
  const issues = confirmed(
    withReferences(assessed, slot, gate !== 'gate2' && plan.requirements.length ? plan.policyReview : undefined),
  );
  if (gate !== 'gate2' && !policyMatches(decision, snapshot.feature.plan)) {
    issues.push({ code: 'policy_snapshot_mismatch' });
  }
  if (partial) return { validity: issues.length ? 'stale' : 'unverified', decision, issues };
  if ((decision.proof !== undefined || proof.status === 'valid') &&
      canonicalJson([decision.proof]) !== canonicalJson([proof])) {
    issues.push({ code: 'proof_changed' });
  }
  const validity = issues.length ? 'stale' : inputs === 'unverified' ? 'unverified' : 'valid';
  if (scope !== 'gate2') return { validity, decision, issues };
  const checked = checkMonitoring(
    snapshot.watch, snapshot.feature.plan.watchPaths, prior.watch, decision, slot.source === candidate, snapshot.pathOf,
  );
  return {
    validity: validity === 'valid' && checked.issues.length ? 'unverified' : validity,
    decision, monitoring: checked.monitoring, issues: [...issues, ...checked.issues],
  };
}

function prerequisite(plan: GateResult): DecisionRecord | undefined {
  return plan.validity === 'valid' && plan.decision?.gate === 'gate1' ? plan.decision : undefined;
}

function prerequisiteUnread(snapshot: PreparedGate, plan: Slot | undefined, design: DecisionRecord) {
  return decisionsUnread(snapshot) &&
    !snapshot.decisions.some(({ id }) => id === design.prerequisiteDecisionId) &&
    (!plan || compareTimestamps((plan.conflict ? plan : plan.decision).decidedAt, design.decidedAt) < 0);
}

function evaluate(snapshot: PreparedGate, nowMs: number, records: ReturnType<typeof history>, candidate?: DecisionRecord) {
  const gate1 = latest(snapshot, nowMs, records.gate1, 'gate1');
  const gate2 = latest(snapshot, nowMs, records.gate2, 'gate2', candidate);
  const { decision } = gate2;
  if (decision?.outcome === 'approved') {
    const previousPlan = gate1.validity === 'unverified' ? gate1.decision : prerequisite(gate1);
    const linked = decision.gate === 'gate1+2'
      ? records.gate1 === records.gate2
      : previousPlan && decision.prerequisiteDecisionId === previousPlan.id;
    if (!linked && !prerequisiteUnread(snapshot, records.gate1, decision)) {
      const stale: GateResult = { ...gate2, validity: 'stale', issues: [...gate2.issues, { code: 'prerequisite_changed' }] };
      return { gate1, gate2: stale };
    }
  }
  return { gate1, gate2 };
}

export function evaluateGateDecisions(input: GateSnapshot, nowMs: number): GateDecisions {
  checkGateTime(nowMs);
  const snapshot = readGate(input);
  return evaluate(snapshot, nowMs, history(snapshot));
}

export function evaluatePreviousPlan(input: GateSnapshot, nowMs: number) {
  const snapshot = readGate(input);
  return latest(snapshot, nowMs, history(snapshot).gate1, 'plan');
}

/** 候補も履歴と同様に parseDecision で検証した、判定中に変化しないプレーンオブジェクトを渡す。 */
export function evaluateGateCandidate(
  input: GateSnapshot,
  nowMs: number,
  candidate: DecisionRecord,
): GateResult {
  checkGateTime(nowMs);
  const snapshot = readGate(input);
  if (candidate.feature !== snapshot.feature.plan.featureId) {
    return { validity: 'invalid', issues: [{ code: 'foreign_reference', id: candidate.feature }] };
  }
  const records = history({ ...snapshot, decisions: [...snapshot.decisions, candidate] });
  const slots = candidate.gate === 'gate1+2' ? [records.gate1, records.gate2] : [records[candidate.gate]];
  if (slots.some((slot) => slot?.conflict && compareTimestamps(slot.decidedAt, candidate.decidedAt) === 0)) {
    return { validity: 'invalid', issues: [{ code: 'decision_conflict' }] };
  }
  if (slots.some((slot) => slot?.conflict || slot?.source !== candidate)) {
    return { validity: 'invalid', issues: [{ code: 'decision_superseded' }] };
  }
  const result = evaluate(snapshot, nowMs, records, candidate);
  return candidate.gate === 'gate1' ? result.gate1 : result.gate2;
}

export function reviewPlan(input: GateSnapshot, nowMs: number, gate: GateKind) {
  checkGateTime(nowMs);
  const snapshot = readGate(input);
  const { prior, gate1 } = history(snapshot);
  const { plan } = snapshot.feature;
  const { questions, incompleteness } = selectSnapshotInputs(snapshot, gate);
  const { issues, warnings } = assessGatePlan({
    plan, design: undefined, gate, at: nowMs, charters: [],
    questions: questions.map(q => q.value), incompleteness: incompleteness.map(inc => inc.value),
  }, prior);
  return {
    plan, questions, incompleteness, issues, warnings, previousPlans: prior.policies.previousPlans,
    previous: { gate1: latest(snapshot, nowMs, gate1, 'plan') },
  };
}

export function reviewGate(
  input: GateSnapshot,
  nowMs: number,
  gate: GateKind,
  audit?: DecisionAudit,
): GateReview {
  checkGateTime(nowMs);
  const snapshot = readGate(input);
  const { prior, gate1 } = history(snapshot);
  const selected = selectSnapshotInputs(snapshot, gate);
  const review = assess(snapshot, gate, nowMs, prior, readAudit(audit, selected.inputHashes), selected);
  const { plan, design } = snapshot.feature;
  const watchHistory = decisionsUnread(snapshot) ? 'unrecoverable' : prior.watch;
  const watch = gate === 'gate1' ? undefined : reviewWatch(snapshot.watch, plan.watchPaths, watchHistory, snapshot.pathOf);
  if (watch && !watch.ok) review.issues.push({ code: watch.reason });
  const prerequisiteDecisionId = gate === 'gate2'
    ? prerequisite(latest(snapshot, nowMs, gate1, 'gate1'))?.id : undefined;
  if (gate === 'gate2' && !prerequisiteDecisionId) review.issues.push({ code: 'gate1_required' });
  const { previousPlans } = prior.policies;
  return { ...review, watch, prerequisiteDecisionId, previousPlans, plan, design: gate === 'gate1' ? undefined : design };
}
