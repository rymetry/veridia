import { isNonBlankString, type DecisionAudit, type DecisionRecord, type GateKind, type ProjectConfig } from '@veridia/schema';
import {
  evaluateGateDecisions, reviewGate, type GateResult, type GateReview, type GateSnapshot,
} from './gate-decisions.ts';
import { answerHash, belongsToGate, canonicalJson, sha256, type GateInputs } from './gate-inputs.ts';
import { PROJECT_FILE } from './layout.ts';
import { targetId } from './policy-review.ts';
import { isPlainRecord, type Diagnostic } from './workspace-facts.ts';

type Request = {
  readonly gate: GateKind;
  readonly featureId: string;
  readonly diagnostics: readonly Diagnostic[];
};

export type ReviewInput = Request & (
  | { readonly snapshot: GateSnapshot }
  | { readonly snapshot: undefined; readonly questions: GateInputs['questions'] }
);

type RecordedList = readonly string[] | '未記録' | '未確認';
type Link = {
  readonly kind: 'rule' | 'anchor' | 'mr';
  readonly id: string;
  readonly requirements: RecordedList;
  readonly questions: RecordedList;
  readonly function?: { readonly id: string; readonly requirements: RecordedList };
  readonly basis: '明記' | '解釈' | '未確認';
};

/** 評価器が返す数値は正確な表記を保ち、表示側で再計算しない。 */
export interface ReviewEvidence {
  readonly links: readonly Link[] | '未記録';
  readonly assumptions: RecordedList;
  readonly omissions: readonly string[] | '未確認';
  readonly counterexamples: readonly string[] | '未確認';
  readonly calculations: '未確認' | readonly {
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
    }[] | '未記録';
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
    readonly gate1: GateResult | { readonly validity: '一括レビューで確認'; readonly decision: DecisionRecord };
    readonly gate2?: GateResult;
  };
  readonly previousPlans?: readonly Pick<DecisionRecord, 'id' | 'formalTargets' | 'policyReview'>[];
  readonly comparison?: ReturnType<typeof compare>;
  readonly evidence?: ReviewEvidence;
  readonly guidance: readonly string[];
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
    if (value === undefined) return '未記録';
    return Array.isArray(value) && value.every(id => typeof id === 'string') ? value : '未確認';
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
        basis: item.basis === '明記' || item.basis === '解釈' ? item.basis : '未確認',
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
    links: links.length ? links : '未記録', assumptions: recordedList(model.assumptions),
    calculations: '未確認', omissions: '未確認', counterexamples: '未確認',
  };
}

function guidanceFor({ design, proofRequired }: GateReview, evidence?: ReviewEvidence) {
  const guidance: string[] = [];
  const links = evidence?.links;
  const count = (kind: Link['kind']) => Array.isArray(links)
    ? new Set(links.filter(link => link.kind === kind).map(link => link.id)).size : 0;
  if (design?.formalModel || proofRequired) {
    if (count('anchor') < 2) {
      guidance.push('Anchor の目安は2点以上です。不足の理由と残るリスクを確認してください。');
    }
    if (count('mr') < 3) {
      guidance.push('MR の目安は3本以上です。不足の理由と残るリスクを確認してください。');
    }
  }
  return guidance;
}

function compare({ inputHashes, plan, previousPlans }: GateReview, previous: GateResult) {
  const inputs = previous.validity === 'none' ? '前回なし'
    : canonicalJson([previous.decision?.inputHashes]) === canonicalJson([inputHashes])
      ? '入力識別値が一致' : '旧正本の内容は比較不能';
  const current = new Map(plan.formalTargets?.map(target => [targetId(target), target]));
  const policies = previousPlans.map(({ id, formalTargets }) => {
    if (!formalTargets) return { decisionId: id, changes: '旧方針は比較不能' };
    const old = new Map(formalTargets.map(target => [targetId(target), target]));
    const changes = [];
    for (const key of new Set([...old.keys(), ...current.keys()])) {
      const before = old.get(key) ?? null;
      const after = current.get(key) ?? null;
      if (canonicalJson(before) !== canonicalJson(after)) changes.push({ before, after });
    }
    return { decisionId: id, changes };
  });
  return { inputs, policies };
}

/** 読み取り時点の入力を再利用する。提示する情報と承認用ハッシュの対象を同一に保つ。 */
export function calculateReview(
  input: ReviewInput, nowMs: number, audit?: DecisionAudit, evidence?: ReviewEvidence,
): ReviewResult {
  const { gate, featureId, diagnostics, snapshot } = input;
  const version = 'review-v1' as const;
  const planOnly = gate === 'gate1';
  if (!snapshot || snapshot.feature.plan.featureId !== featureId) {
    const questions = input.snapshot ? input.snapshot.questions : input.questions;
    return {
      version, featureId, gate, diagnostics, audit, inputHashes: {}, warnings: [], guidance: [],
      issues: snapshot ? [{ code: 'foreign_reference', id: snapshot.feature.plan.featureId }] : [],
      questions: questions.filter(({ value }) => belongsToGate(value, featureId, planOnly)).map(presentQuestion),
    };
  }

  const review = reviewGate(snapshot, nowMs, gate, audit);
  const { gate1, gate2 } = evaluateGateDecisions(snapshot, nowMs);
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
    previous: planOnly ? {
      gate1: gate1.decision?.gate === 'gate1+2' && gate1.decision.outcome === 'approved'
        ? { validity: '一括レビューで確認', decision: gate1.decision } : gate1,
    } : { gate1, gate2 },
    previousPlans: previousPlans.map(({ id, formalTargets, policyReview }) => ({ id, formalTargets, policyReview })),
    comparison: compare(review, planOnly ? gate1 : gate2),
    evidence: presented,
    guidance: guidanceFor(review, presented),
  };
  if (diagnostics.length || review.issues.length) return result;
  return { ...result, reviewHash: sha256(canonicalJson(result)) };
}
