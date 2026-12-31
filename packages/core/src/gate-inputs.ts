import { createHash } from 'node:crypto';
import type {
  AnsweredQuestionRecord,
  ExternalCharterFrontmatter,
  FeatureDesign,
  FeaturePlan,
  GateKind,
  IncompletenessRecord,
  ProjectConfig,
  QuestionRecord,
} from '@veridia/schema';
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

export function answerHash(answer: AnsweredQuestionRecord): string {
  const { id, rationale, decidedBy, answeredAt, operationId } = answer;
  return sha256(JSON.stringify([
    'answer-v1', id, answer.answer, rationale, decidedBy, answeredAt, operationId ?? null,
  ]));
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_, item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]));
  });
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

function planHash(plan: FeaturePlan) {
  const requirements = plan.requirements.map(({ risk: { effectiveLevel: _, ...risk }, ...fields }) =>
    ({ ...fields, risk }));
  return sha256(canonicalJson({ ...plan, requirements }));
}

export function selectGateInputs(snapshot: GateInputs, target: GateKind | 'proof') {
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
  const inputHashes: Record<string, string> = {
    ...projectInputHashes(project, target),
    ...(planOnly ? { [path + '#plan']: planHash(plan) } : { [path]: sha256(bytes) }),
  };
  for (const file of [...questions, ...incompleteness, ...charters]) {
    inputHashes[file.path] = sha256(file.bytes);
  }
  return { inputHashes, questions, incompleteness, charters };
}
