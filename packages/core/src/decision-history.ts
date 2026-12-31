import {
  isValidDecisionIdForGate, normalizeId, parseDecisionAudit,
  type DecisionAudit, type DecisionRecord, type FeaturePlan,
} from '@veridia/schema';
import { compareCodeUnit } from './check-workspace.ts';
import { decisionRounds } from './decision-rounds.ts';
import { assessArtifacts, assessGatePlan, multipleModels, type PriorPlans } from './gate-conditions.ts';
import { belongsToGate, canonicalJson, includesPlanInputs, planHash, recordedInputs, sha256, type GateInputs } from './gate-inputs.ts';
import type { GateIssue } from './gate-issue.ts';
import { advancePolicy, checkPolicyReview, emptyPolicyHistory } from './policy-review.ts';
import { decisionReferenceChecker, type FeatureInputs } from './requirement-lifecycle.ts';
import { advanceWatch, emptyWatchHistory, isWatchBaseline, type WatchHistory } from './watch-paths.ts';

export interface PriorDecisions extends PriorPlans {
  readonly watch: WatchHistory;
}

export type Slot =
  | { readonly conflict: true; readonly decidedAt: string }
  | {
      readonly conflict: false;
      readonly source: DecisionRecord;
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

function snapshotDecision(source: DecisionRecord) {
  const { audit: raw, ...fields } = source;
  const audit = readAudit(raw, fields.inputHashes);
  const decision = 'audit' in source ? { ...fields, audit: audit.audit } : fields;
  return { decision, audit };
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
    if (!isValidDecisionIdForGate(id, 'gate1') && (individual || !isValidDecisionIdForGate(id, 'gate1+2'))) {
      return { code: 'traceability_bypass', id };
    }
    if (target === null) return { code: 'duplicate_id', id };
    if (target?.id !== id) return { code: 'undefined_reference', id };
    if (!isValidDecisionIdForGate(id, target.gate)) return { code: 'traceability_bypass', id };
    if (target.feature !== featureId) return { code: 'foreign_reference', id };
    return target;
  }
  return { index, resolvePlan };
}

/** 改名しても当時の内容は同じ。現存しない版の代わりに現行の値を使わない。 */
function indexByDigest<T>(files: readonly { bytes: Uint8Array; value: T }[]) {
  return new Map(files.map(file => [sha256(file.bytes), file.value]));
}

// 元のファイル名と内部 ID は一致しなくてもよい。未復元の版を全て使っても
// 明記された参照を収容できない場合だけ、当時の不足が確定する。
function fitReferences(
  files: ReadonlyMap<string, string>, recovered: readonly { id: string }[], ids?: readonly string[],
) {
  if (new Set(files.values()).size !== files.size) return false;
  if (new Set(recovered.map(item => normalizeId(item.id))).size !== recovered.length) return false;
  const missing = new Set(ids);
  for (const item of recovered) missing.delete(item.id);
  return missing.size + recovered.length <= files.size;
}

function historicalEvidence(
  { plan, design, bytes }: FeatureInputs & { readonly bytes?: Uint8Array }, sources: GateInputs | undefined,
) {
  const planDigest = planHash(plan);
  const fileDigest = bytes && sha256(bytes);
  const questionsByHash = indexByDigest(sources?.questions ?? []);
  const entriesByHash = indexByDigest(sources?.incompleteness ?? []);
  const chartersByHash = indexByDigest(sources?.charters ?? []);

  return (record: DecisionRecord, prerequisite: DecisionRecord | undefined) => {
    const { gate, proof, baseline, inputHashes } = record;
    const inputs = recordedInputs(inputHashes, gate);
    if (!inputs || proof?.status === 'incomplete' || proof?.status === 'disconnected') return false;
    const { feature } = inputs;
    const matches = feature.digest === (gate === 'gate1' ? planDigest : fileDigest);
    let planMatches = matches;
    if (gate === 'gate2') {
      if (prerequisite?.gate !== 'gate1' || prerequisite.id !== record.prerequisiteDecisionId ||
          !includesPlanInputs(prerequisite.inputHashes, inputHashes, feature.path)) return false;
      planMatches = prerequisite.inputHashes[feature.path + '#plan'] === planDigest;
      if (matches && !planMatches) return false;
    }

    const questions: FeatureInputs['questions'][number][] = [];
    const incompleteness: FeatureInputs['incompleteness'][number][] = [];
    const charters: FeatureInputs['charters'][number][] = [];
    let missingPlanWaivers = false;
    let missingDesignWaivers = false;
    for (const [path, digest] of inputs.questions) {
      const value = questionsByHash.get(digest);
      if (!value) continue;
      if (!belongsToGate(value, plan.featureId, gate === 'gate1')) return false;
      if (gate === 'gate2' && (value.scope === 'plan') !== Object.hasOwn(prerequisite!.inputHashes, path)) return false;
      questions.push(value);
    }
    for (const [path, digest] of inputs.incompleteness) {
      const value = entriesByHash.get(digest);
      // 個別決裁では前提と共有する台帳だけが計画用で、設計の疑義を受容できない。
      const forPlan = gate === 'gate1' || (gate === 'gate2' && Object.hasOwn(prerequisite!.inputHashes, path));
      if (!value) {
        if (forPlan) missingPlanWaivers = true;
        else missingDesignWaivers = true;
        continue;
      }
      if (value.feature !== plan.featureId || (gate !== 'gate1+2' && (value.scope === 'plan') !== forPlan)) return false;
      incompleteness.push(value);
    }
    for (const digest of inputs.charters.values()) {
      const value = chartersByHash.get(digest);
      if (!value) continue;
      if (value.feature !== plan.featureId) return false;
      charters.push(value);
    }
    const designRecord = gate === 'gate1' ? undefined : record;
    if (!fitReferences(inputs.questions, questions, designRecord?.questions) ||
        !fitReferences(inputs.incompleteness, incompleteness, designRecord?.incompleteness) ||
        !fitReferences(inputs.charters, charters)) return false;
    const recovered = { questions, incompleteness, charters, at: record.decidedAt, missingPlanWaivers, missingDesignWaivers };

    const targets = gate === 'gate2' ? prerequisite?.formalTargets : record.formalTargets;
    const proved = proof?.status === 'valid';
    if (proved !== (gate !== 'gate1' && Boolean(targets?.length))) return false;
    if (!planMatches) {
      return !multipleModels(targets ?? []) && !assessArtifacts(recovered, record.decidedAt).issues.length;
    }
    if (gate !== 'gate2' && !policyMatches(record, plan)) return false;
    if (gate !== 'gate1' && isWatchBaseline(baseline) &&
        canonicalJson(baseline.currentPaths) !== canonicalJson(plan.watchPaths)) return false;
    const result = assessGatePlan({
      plan, design: matches ? design : undefined, gate, ...recovered, missingCharters: inputs.charters.size - charters.length,
    });
    return !result.issues.length && (!result.auditRequired || !!record.audit);
  };
}

export function featureInputs(input: GateInputs) {
  return {
    ...input.feature,
    questions: input.questions.map((item) => item.value),
    incompleteness: input.incompleteness.map((item) => item.value),
    charters: input.charters.map((item) => item.value),
  };
}

export function decisionHistory(
  records: readonly DecisionRecord[], input: FeatureInputs & { readonly bytes?: Uint8Array }, sources?: GateInputs,
) {
  const { featureId } = input.plan;
  const { index, resolvePlan } = decisionIndex(records, featureId);
  const { references, duplicates: artifactDuplicates } = decisionReferenceChecker(input);
  const consistent = historicalEvidence(input, sources);
  const related = records.filter((record) => record.feature === featureId);
  let gate1: Slot | undefined;
  let gate2: Slot | undefined;
  const duplicates = [...new Set(related.map((d) => d.id))]
    .filter((id) => index.get(normalizeId(id)) === null).sort()
    .map((id) => ({ code: 'duplicate_id' as const, id }));
  let prior: PriorDecisions = { policies: emptyPolicyHistory(resolvePlan), watch: emptyWatchHistory(), duplicates, artifactDuplicates };
  let appliedPlan: DecisionRecord | undefined;

  function resolve(round: DecisionRecord[], conflict: boolean): Slot {
    const source = round[0]!;
    if (conflict) return { conflict: true, decidedAt: source.decidedAt };
    const { decision, audit } = snapshotDecision(source);
    const { prerequisiteDecisionId } = decision;
    const issues = references(decision);
    if (decision.policyReview) {
      const formalTargets = decision.gate === 'gate2' ? appliedPlan?.formalTargets : decision.formalTargets;
      for (const issue of checkPolicyReview({ formalTargets, policyReview: decision.policyReview }, prior.policies)) {
        issues.push(issue);
      }
    }
    if (prerequisiteDecisionId !== undefined) {
      const target = resolvePlan(prerequisiteDecisionId, true);
      if ('code' in target) issues.push(target);
    }
    const eligible = !duplicates.length && !issues.length && !audit.issues.length && consistent(decision, appliedPlan);
    return { conflict, source, decision, prior, references: issues, audit, eligible };
  }

  for (const round of decisionRounds(related)) {
    round.sort((a, b) => compareCodeUnit(a.id, b.id));
    const plans = round.filter((d) => d.gate !== 'gate2');
    const designs = round.filter((d) => d.gate !== 'gate1');
    const joint = round.some((d) => d.gate === 'gate1+2');
    let { policies, watch } = prior;
    if (plans.length) {
      gate1 = resolve(plans, (joint ? round : plans).length > 1);
      const slot = gate1;
      const approvals = plans.filter(approved).map(item => slot.conflict ? snapshotDecision(item).decision : slot.decision);
      const transition = advancePolicy(policies, approvals, gate1.conflict || !gate1.eligible);
      policies = transition.policies;
      appliedPlan = transition.applied ? plans[0] : undefined;
    }
    if (designs.length) {
      gate2 = joint ? gate1! : resolve(designs, designs.length > 1);
      const blocked = gate2.conflict || !gate2.eligible || (joint && !appliedPlan);
      watch = advanceWatch(watch, designs.filter(approved), blocked);
    }
    prior = { policies, watch, duplicates, artifactDuplicates };
  }
  return { gate1, gate2, prior };
}

function approved(record: DecisionRecord) {
  return record.outcome === 'approved';
}
