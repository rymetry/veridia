import {
  compareTimestamps, isValidDecisionIdForGate, normalizeId, parseDecisionAudit,
  type DecisionAudit, type DecisionRecord, type FeaturePlan,
} from '@veridia/schema';
import { compareCodeUnit } from './layout.ts';
import { decisionRounds } from './decision-rounds.ts';
import { assessArtifacts, inspectFeature, multipleModels, type PriorPlans } from './gate-conditions.ts';
import { belongsToGate, canonicalJson, includesPlanInputs, planHash, recordedInputs, sha256, type GateInputs } from './gate-inputs.ts';
import type { GateIssue } from './gate-issue.ts';
import { advancePolicy, assessPolicy, emptyPolicyHistory } from './policy-review.ts';
import { consistentEnvelope, consistentReferences, decisionReferenceChecker, type FeatureInputs } from './requirement-lifecycle.ts';
import {
  advanceWatch, canConfirmWatch, emptyWatchHistory, isLegacyBaseline, isWatchBaseline, snapshotBaseline, type WatchHistory,
} from './watch-paths.ts';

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
      readonly references: {
        readonly artifacts: readonly GateIssue[];
        readonly duplicateDocuments: ReadonlySet<string>;
        readonly policy: ReturnType<typeof assessPolicy> | undefined;
        readonly prerequisite: GateIssue | undefined;
      };
      readonly audit: ReturnType<typeof readAudit>;
      readonly eligible: boolean;
    };

export function readAudit(raw: DecisionAudit | undefined, hashes?: DecisionRecord['inputHashes']) {
  const issues: GateIssue[] = [];
  let audit: DecisionAudit | undefined;
  if (raw !== undefined) {
    const result = parseDecisionAudit(raw);
    if (!result.ok) issues.push({ code: 'audit_invalid' });
    else {
      audit = result.value;
      if (hashes && canonicalJson(audit.inputHashes) !== canonicalJson(hashes)) issues.push({ code: 'audit_inputs_changed' });
      if (audit.unresolvedFindings.P0 || audit.unresolvedFindings.P1) issues.push({ code: 'audit_findings' });
    }
  }
  return { audit, issues };
}

function snapshotDecision(source: DecisionRecord) {
  const { audit: raw, ...fields } = source;
  if (fields.baseline) fields.baseline = snapshotBaseline(fields.baseline);
  const audit = readAudit(raw, fields.inputHashes);
  const decision = 'audit' in source ? { ...fields, audit: audit.audit } : fields;
  return { decision, audit };
}

export function policyMatches(record: DecisionRecord, plan: FeaturePlan) {
  return canonicalJson([record.formalTargets, record.policyReview]) ===
    canonicalJson([plan.formalTargets ?? [], plan.policyReview]);
}

function decisionIndex(
  records: readonly DecisionRecord[], featureId: string, duplicateDecisionIds?: readonly string[],
) {
  const index = new Map<string, DecisionRecord | null>();
  duplicateDecisionIds?.forEach(id => index.set(normalizeId(id), null));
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

// 復元できた資料と明示参照の和集合が、当時のファイル数に収まる必要がある。
function fitReferences(
  count: number, recovered: readonly { id: string }[], ...references: (readonly string[] | undefined)[]
) {
  const ids = new Set(recovered.map(item => item.id));
  if (ids.size !== recovered.length) return false;
  for (const list of references) list?.forEach(id => ids.add(id));
  return ids.size <= count && new Set(Array.from(ids, normalizeId)).size === ids.size;
}

type Source =
  | { kind: 'feature' }
  | { kind: 'question'; value: FeatureInputs['questions'][number] }
  | { kind: 'entry'; value: FeatureInputs['incompleteness'][number] }
  | { kind: 'charter'; value: FeatureInputs['charters'][number] };

function historicalEvidence(
  { plan, design, bytes }: FeatureInputs & { readonly bytes?: Uint8Array }, sources: GateInputs | undefined,
) {
  const planDigest = planHash(plan);
  const fileDigest = bytes && sha256(bytes);
  // 改名後も同じ生バイトを照合し、別種別の既知資料を未復元の資料と混同しない。
  const known = new Map<string, Source>();
  if (fileDigest) known.set(fileDigest, { kind: 'feature' });
  for (const { bytes, value } of sources?.questions ?? []) known.set(sha256(bytes), { kind: 'question', value });
  for (const { bytes, value } of sources?.incompleteness ?? []) known.set(sha256(bytes), { kind: 'entry', value });
  for (const { bytes, value } of sources?.charters ?? []) known.set(sha256(bytes), { kind: 'charter', value });

  return (record: DecisionRecord, prerequisite: DecisionRecord | undefined) => {
    const { gate, proof, baseline, inputHashes } = record;
    const inputs = recordedInputs(inputHashes, gate);
    if (!inputs || proof?.status === 'incomplete' || proof?.status === 'disconnected') return false;
    const { feature } = inputs;
    const raw = [...inputs.questions.values(), ...inputs.incompleteness.values(), ...inputs.charters.values()];
    if (gate !== 'gate1') {
      const source = known.get(feature.digest);
      if (source && source.kind !== 'feature') return false;
      raw.push(feature.digest);
    }
    if (new Set(raw).size !== raw.length) return false;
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
    let completePlan = true;
    let completeDesign = true;
    for (const [path, digest] of inputs.questions) {
      const source = known.get(digest);
      if (!source) continue;
      if (source.kind !== 'question' || !belongsToGate(source.value, plan.featureId, gate === 'gate1')) return false;
      if (gate === 'gate2' && (source.value.scope === 'plan') !== Object.hasOwn(prerequisite!.inputHashes, path)) return false;
      questions.push(source.value);
    }
    for (const [path, digest] of inputs.incompleteness) {
      const source = known.get(digest);
      // 個別設計で計画と共有する台帳は設計の疑義を受容できない。
      const forPlan = gate === 'gate1' || (gate === 'gate2' && Object.hasOwn(prerequisite!.inputHashes, path));
      if (!source) {
        if (forPlan) completePlan = false;
        else completeDesign = false;
        continue;
      }
      if (source.kind !== 'entry' || source.value.feature !== plan.featureId ||
          (gate !== 'gate1+2' && (source.value.scope === 'plan') !== forPlan)) return false;
      incompleteness.push(source.value);
    }
    for (const digest of inputs.charters.values()) {
      const source = known.get(digest);
      if (!source) continue;
      if (source.kind !== 'charter' || source.value.feature !== plan.featureId) return false;
      charters.push(source.value);
    }
    // Gate 1 の明示参照には設計資料も含められる。全 scope を束縛する設計決裁でまとめて照合する。
    const designRecord = gate === 'gate1' ? undefined : record;
    const linked = gate === 'gate2' ? prerequisite : undefined;
    if (!fitReferences(inputs.questions.size, questions, designRecord?.questions, linked?.questions) ||
        !fitReferences(inputs.incompleteness.size, incompleteness, designRecord?.incompleteness, linked?.incompleteness) ||
        !fitReferences(inputs.charters.size, charters)) return false;
    const recovered = { questions, incompleteness, charters };

    const targets = (linked ?? record).formalTargets;
    if (!consistentReferences(recovered, targets, record, linked)) return false;
    const proved = proof?.status === 'valid';
    if (proved !== (gate !== 'gate1' && Boolean(targets?.length))) return false;
    if (!planMatches) {
      return !multipleModels(targets ?? []) && charters.every(consistentEnvelope) &&
        !assessArtifacts(recovered, record.decidedAt).issues.length;
    }
    if (gate !== 'gate2' && !policyMatches(record, plan)) return false;
    if (gate !== 'gate1' && isWatchBaseline(baseline) &&
        canonicalJson([baseline.currentPaths]) !== canonicalJson([plan.watchPaths])) return false;
    const { evaluation, charterIssues, planWaivers, designWaivers } = inspectFeature({
      plan, design: matches ? design : undefined, gate, ...recovered, at: record.decidedAt,
    });
    if (evaluation.issues.length || (evaluation.auditRequired && !record.audit)) return false;
    if (completePlan && planWaivers.length) return false;
    if (completeDesign && designWaivers.length) return false;
    return charters.length !== inputs.charters.size || !charterIssues.length;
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
  const { index, resolvePlan } = decisionIndex(records, featureId, sources?.duplicateDecisionIds);
  const categoriesWithUnknownOwners = new Set(sources?.unparsed?.filter(item => !item.ownerFeatureId).map(item => item.category));
  const { references, duplicates: artifactDuplicates, foreignSessions } =
    decisionReferenceChecker(input, sources?.draftReferences, categoriesWithUnknownOwners);
  const consistent = historicalEvidence(input, sources);
  const related = records.filter((record) => record.feature === featureId);
  let gate1: Slot | undefined;
  let gate2: Slot | undefined;
  const duplicates = [...new Set(related.map((d) => d.id))]
    .filter((id) => index.get(normalizeId(id)) === null).sort()
    .map((id) => ({ code: 'duplicate_id' as const, id }));
  // 履歴の採用は欠落が分かった時点から止める。現在の効力を検査するときは
  // それ以前の計画決裁も含め、全件から確定した欠落を同じ集合で参照する。
  const missingPrerequisites = new Set<string>();
  let prior: PriorDecisions = {
    policies: emptyPolicyHistory(resolvePlan), watch: emptyWatchHistory(),
    duplicates, artifactDuplicates, foreignSessions, missingPrerequisites,
  };
  let appliedPlan: DecisionRecord | undefined;

  function prepare(source: DecisionRecord) {
    const { decision, audit } = snapshotDecision(source);
    const { prerequisiteDecisionId } = decision;
    const target = prerequisiteDecisionId === undefined ? undefined : resolvePlan(prerequisiteDecisionId, true);
    const prerequisite = target && 'code' in target ? target : undefined;
    if (target && approved(decision) &&
        ('code' in target || !approved(target) || compareTimestamps(target.decidedAt, decision.decidedAt) > 0)) {
      missingPrerequisites.add(prerequisiteDecisionId!);
    }
    return { source, decision, audit, target, prerequisite };
  }

  function resolve(entry: ReturnType<typeof prepare>, conflict: boolean): Slot {
    if (conflict) return { conflict: true, decidedAt: entry.decision.decidedAt };
    const { source, decision, audit, target, prerequisite } = entry;
    // 不成立でも直近の前提に記録された対象で対応表を照合する。履歴の採用には appliedPlan を使う。
    const plan = gate1 && !gate1.conflict && gate1.source === target ? gate1.decision : appliedPlan;
    const formalTargets = decision.gate === 'gate2' ? plan?.formalTargets : decision.formalTargets;
    const { issues: artifacts, duplicateDocuments } = references(decision);
    const policy = decision.policyReview && assessPolicy({ formalTargets, policyReview: decision.policyReview }, prior.policies);
    // 一括決裁の採用には基準点の連続性も必要。旧形式と値だけの計画検査では既存の方針を引き継ぐ。
    const { gate, baseline } = decision;
    const watchEligible = gate !== 'gate1+2' || (baseline === undefined && !sources) ||
      (baseline && isLegacyBaseline(baseline)) || canConfirmWatch(prior.watch, baseline);
    const eligible = !missingPrerequisites.size && watchEligible && !duplicates.length && !artifacts.length &&
      !policy?.issues.length && !policy?.references.size && !audit.issues.length && consistent(decision, appliedPlan);
    return {
      conflict, source, decision, prior, references: { artifacts, duplicateDocuments, policy, prerequisite }, audit, eligible,
    };
  }

  for (const round of decisionRounds(related)) {
    round.sort((a, b) => compareCodeUnit(a.id, b.id));
    const entries = round.map(prepare);
    const plans = entries.filter(({ decision }) => decision.gate !== 'gate2');
    const designs = entries.filter(({ decision }) => decision.gate !== 'gate1');
    const joint = entries.some(({ decision }) => decision.gate === 'gate1+2');
    let { policies, watch } = prior;
    if (plans.length) {
      gate1 = resolve(plans[0]!, (joint ? round : plans).length > 1);
      const approvals = plans.map(item => item.decision).filter(approved);
      const transition = advancePolicy(policies, approvals, gate1.conflict || !gate1.eligible);
      policies = transition.policies;
      appliedPlan = transition.applied ? approvals[0] : undefined;
    }
    if (designs.length) {
      gate2 = joint ? gate1! : resolve(designs[0]!, designs.length > 1);
      const blocked = gate2.conflict || !gate2.eligible || (joint && !appliedPlan);
      watch = advanceWatch(watch, designs.map(item => item.decision).filter(approved), blocked);
    }
    prior = { ...prior, policies, watch };
  }
  return { gate1, gate2, prior };
}

function approved(record: DecisionRecord) {
  return record.outcome === 'approved';
}
