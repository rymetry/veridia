import { isNonBlankString, type DecisionAudit, type DecisionRecord, type GateKind, type ProjectConfig } from '@veridia/schema';
import {
  compareDecisionInputs, evaluateGateDecisions, evaluatePreviousPlan, reviewGate, type GateResult, type GateReview, type GateSnapshot,
} from './gate-decisions.ts';
import { readAudit } from './decision-history.ts';
import { assessArtifacts } from './gate-conditions.ts';
import { answerHash, belongsToGate, canonicalJson, sha256, type GateInputs } from './gate-inputs.ts';
import { checkGateTime } from './gate-plan.ts';
import { PROJECT_FILE } from './layout.ts';
import { targetId } from './policy-review.ts';
import { isPlainRecord, type Diagnostic } from './workspace-facts.ts';

type Request = {
  readonly gate: GateKind;
  readonly featureId: string;
  readonly diagnostics: readonly Diagnostic[];
};

export type ReviewInput = Request & (
  | {
      readonly snapshot: GateSnapshot;
      readonly previousWatch?: GateSnapshot['watch'];
    }
  | {
      readonly snapshot: undefined;
      readonly questions: GateInputs['questions'];
      readonly partial?: Pick<GateReview, 'plan' | 'incompleteness'>;
    }
);

type RecordedList = readonly string[] | 'not_recorded' | 'unverified';
type Link = {
  readonly kind: 'rule' | 'anchor' | 'mr';
  readonly id: string;
  readonly requirements: RecordedList;
  readonly questions: RecordedList;
  readonly function?: { readonly id: string; readonly requirements: RecordedList };
  readonly basis: 'explicit' | 'interpretation' | 'unverified';
};

/** 評価器が返す数値は正確な表記を保ち、表示側で再計算しない。 */
export interface ReviewEvidence {
  readonly links: readonly Link[] | 'not_recorded';
  readonly assumptions: RecordedList;
  readonly omissions: readonly string[] | 'unverified';
  readonly counterexamples: readonly string[] | 'unverified';
  readonly calculations: 'unverified' | readonly {
    readonly functionId: string;
    readonly input: readonly string[];
    readonly expansion: string;
    readonly intermediateValues: readonly { readonly expression: string; readonly value: string }[];
    readonly rounding: readonly {
      readonly at: string;
      readonly target: string;
      readonly order: string;
      readonly direction: string;
    }[];
    readonly result: string;
    readonly alternatives: readonly {
      readonly assumption: string; readonly result: string; readonly difference: string;
    }[] | 'not_recorded';
  }[];
}

type Located<T> = T & { readonly path: string };
type Selection = Pick<GateReview, 'inputHashes' | 'issues' | 'warnings' | 'audit'>;
type Materials = Omit<GateReview, keyof Selection | 'questions' | 'incompleteness' | 'charters' | 'previousPlans'>;

export interface ReviewResult extends Request, Selection, Partial<Materials> {
  readonly version: 'review-v1';
  readonly project?: Partial<ProjectConfig>;
  readonly questions: readonly ReturnType<typeof presentQuestion>[];
  readonly incompleteness?: readonly Located<GateInputs['incompleteness'][number]['value']>[];
  readonly charters?: readonly Located<GateInputs['charters'][number]['value']>[];
  readonly previous?: {
    readonly gate1: GateResult;
    readonly gate2?: GateResult;
  };
  readonly previousPlans?: readonly Pick<DecisionRecord, 'id' | 'formalTargets' | 'policyReview'>[];
  readonly comparison?: ReturnType<typeof compare>;
  readonly evidence?: ReviewEvidence;
  readonly guidance: readonly ('few_anchors' | 'few_mrs')[];
  readonly reviewHash?: string;
}

function located<T>({ path, value }: { path: string; value: T }): Located<T> {
  return { path, ...value };
}

function presentQuestion({ path, value }: GateInputs['questions'][number]) {
  return value.status === 'answered' ? { path, ...value, answerHash: answerHash(value) } : { path, ...value };
}

function recordedEvidence(model: Readonly<Record<string, unknown>> = {}): ReviewEvidence {
  const links: Link[] = [];
  function recordedList(value: unknown): RecordedList {
    if (value === undefined) return 'not_recorded';
    return Array.isArray(value) && value.every(id => typeof id === 'string') ? value : 'unverified';
  }
  const functions = new Map<unknown, Link['function']>();
  function append(kind: Link['kind'], items: unknown, parent?: Link['function']) {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (!isPlainRecord(item) || typeof item.id !== 'string' || !isNonBlankString(item.id)) continue;
      const owner = parent ?? functions.get(item.function);
      links.push({
        ...(owner && { function: owner }),
        kind, id: item.id, requirements: recordedList(item.requirements), questions: recordedList(item.questions),
        basis: item.basis === '明記' || item.basis === 'explicit' ? 'explicit'
          : item.basis === '解釈' || item.basis === 'interpretation' ? 'interpretation' : 'unverified',
      });
    }
  }
  if (isPlainRecord(model.functions)) {
    for (const [id, body] of Object.entries(model.functions)) {
      if (!isPlainRecord(body)) continue;
      const owner = { id, requirements: recordedList(body.requirements) };
      functions.set(id, owner);
      append('rule', body.rules, owner);
    }
  }
  append('anchor', model.anchors);
  append('mr', model.metamorphicRelations);
  return {
    links: links.length ? links : 'not_recorded', assumptions: recordedList(model.assumptions),
    calculations: 'unverified', omissions: 'unverified', counterexamples: 'unverified',
  };
}

function guidanceFor({ design, proofRequired }: GateReview, evidence?: ReviewEvidence) {
  const guidance: ReviewResult['guidance'][number][] = [];
  const links = evidence?.links;
  const count = (kind: Link['kind']) => Array.isArray(links)
    ? new Set(links.filter(link => link.kind === kind).map(link => link.id)).size : 0;
  if (design?.formalModel || proofRequired) {
    if (count('anchor') < 2) {
      guidance.push('few_anchors');
    }
    if (count('mr') < 3) {
      guidance.push('few_mrs');
    }
  }
  return guidance;
}

function compare(snapshot: GateSnapshot, gate: GateKind, { inputHashes, plan, previousPlans }: GateReview, previous: GateResult) {
  const inputs = previous.validity === 'none' ? 'none'
    : previous.issues.some(issue => issue.code === 'decision_conflict') ? 'conflict'
    : previous.decision && compareDecisionInputs(snapshot, gate, inputHashes, previous.decision) === 'match'
      ? 'match' : 'unavailable';
  const current = new Map(plan.formalTargets?.map(target => [targetId(target), target]));
  const policies = previousPlans.map(({ id, formalTargets }) => {
    if (!formalTargets) return { decisionId: id, changes: 'unavailable' as const };
    const old = new Map(formalTargets.map(target => [targetId(target), target]));
    const changes = [];
    for (const key of new Set([...old.keys(), ...current.keys()])) {
      const before = old.get(key) ?? null;
      const after = current.get(key) ?? null;
      if (canonicalJson(before) !== canonicalJson(after)) changes.push({ before, after });
    }
    return { decisionId: id, changes };
  });
  return { inputs, policies } as const;
}

/** 読み取り時点の入力を再利用する。提示する情報と承認用ハッシュの対象を同一に保つ。 */
export function calculateReview(
  input: ReviewInput, nowMs: number, audit?: DecisionAudit, evidence?: ReviewEvidence,
): ReviewResult {
  checkGateTime(nowMs);
  const { gate, featureId, diagnostics, snapshot } = input;
  const version = 'review-v1' as const;
  const planOnly = gate === 'gate1';
  if (!snapshot || snapshot.feature.plan.featureId !== featureId) {
    const partial = input.snapshot ? undefined : input.partial;
    const owner = (snapshot?.feature.plan ?? partial?.plan)?.featureId;
    const questions = (input.snapshot ? input.snapshot.questions : input.questions)
      .filter(({ value }) => belongsToGate(value, featureId, planOnly));
    const summary = readAudit(audit);
    const result = {
      version, featureId, gate, diagnostics, audit: summary.audit, inputHashes: {}, warnings: [], guidance: [],
      questions: questions.map(presentQuestion),
    };
    if (!partial || owner !== featureId) {
      if (owner) summary.issues.unshift({ code: 'foreign_reference', id: owner });
      return { ...result, issues: summary.issues };
    }
    const incompleteness = partial.incompleteness.filter(({ value }) => belongsToGate(value, featureId, planOnly));
    const { issues } = assessArtifacts({
      questions: questions.map(q => q.value), incompleteness: incompleteness.map(entry => entry.value),
    }, nowMs);
    return { ...result, plan: partial.plan, incompleteness: incompleteness.map(located), issues: [...issues, ...summary.issues] };
  }

  const review = reviewGate(snapshot, nowMs, gate, audit);
  const previous = planOnly
    ? { gate1: evaluatePreviousPlan(snapshot, nowMs) }
    : evaluateGateDecisions({ ...snapshot, watch: input.previousWatch ?? snapshot.watch }, nowMs);
  const { plan, questions, incompleteness, charters, previousPlans, ...assessment } = review;
  const { retired, ...active } = plan;
  const requirements = retired?.requirements;
  const project = Object.fromEntries(Object.entries(snapshot.project).filter(([key]) =>
    Object.hasOwn(review.inputHashes, PROJECT_FILE + '#' + key)));
  const presented = planOnly ? undefined : evidence ?? recordedEvidence(review.design?.formalModel);
  const result: ReviewResult = {
    version, featureId, gate, diagnostics, ...assessment, project,
    plan: planOnly ? { ...active, ...(requirements?.length && { retired: { requirements } }) } : plan,
    questions: questions.map(presentQuestion),
    incompleteness: incompleteness.map(located),
    charters: charters.map(located),
    previous,
    previousPlans: previousPlans.map(({ id, formalTargets, policyReview }) => ({ id, formalTargets, policyReview })),
    comparison: compare(snapshot, gate, review, 'gate2' in previous ? previous.gate2 : previous.gate1),
    evidence: presented,
    guidance: guidanceFor(review, presented),
  };
  if (diagnostics.length || review.issues.length) return result;
  return { ...result, reviewHash: sha256(canonicalJson(result)) };
}
