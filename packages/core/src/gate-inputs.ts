import { createHash } from 'node:crypto';
import type {
  AnsweredQuestionRecord,
  AnswerHistoryEntry,
  ExternalCharterFrontmatter,
  FeatureDesign,
  FeaturePlan,
  GateKind,
  IncompletenessRecord,
  ProjectConfig,
  QuestionRecord,
} from '@veridia/schema';
import type { GateIssue } from './gate-issue.ts';
import { PROJECT_FILE } from './layout.ts';

export interface SourceFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

/** 正本の同じ読み取りから得た生バイトとスキーマ検証済みの値。 */
export interface GateInputs {
  readonly project: ProjectConfig;
  readonly feature: SourceFile & { readonly plan: FeaturePlan; readonly design: FeatureDesign };
  readonly questions: readonly (SourceFile & { readonly value: QuestionRecord })[];
  readonly incompleteness: readonly (SourceFile & { readonly value: IncompletenessRecord })[];
  readonly charters: readonly (SourceFile & { readonly value: ExternalCharterFrontmatter })[];
}

export function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export type AnswerVersion = AnsweredQuestionRecord | (AnswerHistoryEntry & { readonly id: string });

export function answerHash(answer: AnswerVersion): string {
  const { id, rationale, decidedBy, answeredAt, operationId } = answer;
  return sha256(JSON.stringify([
    'answer-v1', id, answer.answer, rationale, decidedBy, answeredAt, operationId ?? null,
  ]));
}

export function checkAnswerHistory(question: AnsweredQuestionRecord): readonly GateIssue[] {
  const { history, id, operationId } = question;
  if (!history) return [];
  const issues: GateIssue[] = [];
  const seen = new Set<string>();
  function checkOperation(value: string | undefined) {
    if (value === undefined) return;
    if (seen.has(value)) issues.push({ code: 'operation_id_reused', id });
    seen.add(value);
  }
  checkOperation(operationId);
  for (const entry of history) {
    if (answerHash({ ...entry, id }) !== entry.answerHash) {
      issues.push({ code: 'answer_hash_mismatch', id });
    }
    checkOperation(entry.operationId);
  }
  return issues;
}

export function canonicalJson(value: unknown): string {
  const json = JSON.stringify(value, (_, item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]));
  });
  if (json === undefined) throw new TypeError('JSON に変換できない値です');
  return json;
}

export function projectInputHashes(
  project: ProjectConfig,
  target: GateKind | 'proof' | 'gate4' | 'execution',
): Readonly<Record<string, string>> {
  const sections: (keyof ProjectConfig)[] = ['schemaVersion', 'commonAssumptions'];
  const planning = target === 'gate1' || target === 'gate1+2';
  if (planning) sections.push('valueProfile');
  if (planning || target === 'gate4') sections.push('exitCriteria');
  if (target === 'execution') sections.push('allowedEnvironments');
  return Object.fromEntries(sections.map((key) => [
    `${PROJECT_FILE}#${key}`, sha256(canonicalJson(project[key])),
  ]));
}

export function planHash(plan: FeaturePlan) {
  const requirements = plan.requirements.map(({ risk: { effectiveLevel: _, ...risk }, ...fields }) =>
    ({ ...fields, risk }));
  const retiredRequirements = plan.retired?.requirements;
  const retired = retiredRequirements?.length ? { requirements: retiredRequirements } : undefined;
  return sha256(canonicalJson({ ...plan, requirements, retired }));
}

export interface SelectedGateInputs extends Pick<GateInputs, 'questions' | 'incompleteness' | 'charters'> {
  readonly inputHashes: Readonly<Record<string, string>>;
}

export function selectGateInputs(snapshot: GateInputs, target: GateKind | 'proof'): SelectedGateInputs {
  const { feature, project } = snapshot;
  const { plan, path, bytes } = feature;
  const planOnly = target === 'gate1';
  function related({ value }: { value: QuestionRecord | IncompletenessRecord }) {
    return value.feature === plan.featureId && (!planOnly || value.scope === 'plan');
  }
  const questions = snapshot.questions.filter(related);
  const incompleteness = snapshot.incompleteness.filter(related);
  const charters = planOnly ? [] : snapshot.charters.filter(({ value }) =>
    value.feature === plan.featureId);
  const inputHashes: Record<string, string> = Object.assign(Object.create(null), {
    ...projectInputHashes(project, target),
    ...(planOnly ? { [path + '#plan']: planHash(plan) } : { [path]: sha256(bytes) }),
  });
  for (const file of [...questions, ...incompleteness, ...charters]) {
    inputHashes[file.path] = sha256(file.bytes);
  }
  return { inputHashes, questions, incompleteness, charters };
}
