import { createHash } from 'node:crypto';
import {
  isSha256Hex,
  SCHEMA_VERSION,
  type AnsweredQuestionRecord,
  type ExternalCharterFrontmatter,
  type FeatureDesign,
  type FeaturePlan,
  type GateKind,
  type IncompletenessRecord,
  type ProjectConfig,
  type QuestionRecord,
} from '@veridia/schema';
import type { GateIssue } from './gate-issue.ts';
import { directoryOf, managedPathKey } from './managed-path.ts';
import { PROJECT_FILE, TIER1_DIRECTORIES } from './layout.ts';

export interface SourceFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

// 正本一覧と監視一覧に同じファイルが含まれても、判定中は同じパスを使う。
export function filePaths() {
  const names = new Map<SourceFile, string>();
  return (file: SourceFile) => {
    const name = names.get(file) ?? file.path;
    names.set(file, name);
    return name;
  };
}

/** 承認の可否と前回の決裁を判定するため、正本として確定できなかった資料の既知の情報を残す。 */
export interface UnparsedSource {
  /** ディレクトリを指す場合は、配下をすべて含む。 */
  readonly path: string;
  /** 正本として確定した内容を読めなければ省く。 */
  readonly sha256?: string;
  readonly category: 'project' | (typeof TIER1_DIRECTORIES)[number]['category'];
  readonly ownerFeatureId: string | null;
  readonly scope: 'plan' | 'design' | null;
}

export function covers(path: string, target: string) {
  return (target + '/').startsWith(path + '/');
}

/** 同じ読み取りから得た生バイトとスキーマ検証済みのプレーンオブジェクト。判定中に値が変わる getter 等は対象外。 */
export interface GateInputs {
  /** 検証に失敗した資料でも識別できる参照先。履歴の所属確認だけに使い、回答や受容の根拠にはしない。 */
  readonly draftReferences?: readonly { readonly id: string; readonly feature: string }[];
  /** スキーマ検証前の決裁を含めて重複が確定した ID。 */
  readonly duplicateDecisionIds?: readonly string[];
  readonly unparsed?: readonly UnparsedSource[];
  readonly project: ProjectConfig;
  readonly feature: SourceFile & { readonly plan: FeaturePlan; readonly design: FeatureDesign };
  readonly questions: readonly (SourceFile & { readonly value: QuestionRecord })[];
  readonly incompleteness: readonly (SourceFile & { readonly value: IncompletenessRecord })[];
  readonly charters: readonly (SourceFile & { readonly value: ExternalCharterFrontmatter })[];
}

export function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export type AnswerVersion = Pick<AnsweredQuestionRecord,
  'id' | 'answer' | 'rationale' | 'decidedBy' | 'answeredAt' | 'operationId'>;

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

type InputTarget = GateKind | 'proof' | 'gate4' | 'execution';

function projectSections(target: InputTarget) {
  const sections: (keyof ProjectConfig)[] = ['schemaVersion', 'commonAssumptions'];
  const planning = target === 'gate1' || target === 'gate1+2';
  if (planning) sections.push('valueProfile');
  if (planning || target === 'gate4') sections.push('exitCriteria');
  if (target === 'execution') sections.push('allowedEnvironments');
  return sections.map((section) => ({ section, key: PROJECT_FILE + '#' + section }));
}

export function projectInputHashes(project: ProjectConfig, target: InputTarget) {
  return Object.fromEntries(projectSections(target).map(({ section, key }) => [
    key, sha256(canonicalJson(project[section])),
  ]));
}

export function categoryOf(path: string) {
  const directory = directoryOf(path);
  const spec = TIER1_DIRECTORIES.find(item => item.directory === directory);
  return spec?.pattern.test(path.slice(spec.directory.length + 1)) ? spec.category : undefined;
}

/** 鮮度では全パスの完全一致が必要。履歴では、当時のキー集合が成立し得たかを調べる。 */
export function recordedInputs(hashes: Readonly<Record<string, string>>, gate: GateKind) {
  const keys = new Set(Object.keys(hashes));
  const paths = new Set<string>();
  for (const [key, digest] of Object.entries(hashes)) {
    const name = managedPathKey(key);
    if (typeof digest !== 'string' || !isSha256Hex(digest) || paths.has(name)) return;
    paths.add(name);
  }
  for (const { key } of projectSections(gate)) {
    if (!keys.delete(key)) return;
  }
  if (hashes[PROJECT_FILE + '#schemaVersion'] !== sha256(canonicalJson(SCHEMA_VERSION))) return;
  let feature: { path: string; digest: string } | undefined;
  const questions = new Map<string, string>();
  const incompleteness = new Map<string, string>();
  const charters = new Map<string, string>();
  for (const key of keys) {
    const planKey = key.endsWith('#plan');
    const path = planKey ? key.slice(0, -5) : key;
    const category = categoryOf(path);
    const digest = hashes[key]!;
    if (category === 'features') {
      if (feature || (gate === 'gate1') !== planKey) return;
      feature = { path, digest };
    } else if (planKey) return;
    else if (category === 'questions') questions.set(path, digest);
    else if (category === 'incompleteness') incompleteness.set(path, digest);
    else if (category === 'exploratory' && gate !== 'gate1') charters.set(path, digest);
    else return;
  }
  if (feature) return { feature, questions, incompleteness, charters };
}

/** 個別設計は同じ機能の計画に、共通の設定と全ての計画資料を引き継ぐ。 */
export function includesPlanInputs(
  plan: Readonly<Record<string, string>>, design: Readonly<Record<string, string>>, path: string,
) {
  const key = path + '#plan';
  for (const [name, digest] of Object.entries(plan)) {
    if (name === key || name === PROJECT_FILE + '#valueProfile' || name === PROJECT_FILE + '#exitCriteria') continue;
    if (design[name] !== digest) return false;
  }
  return true;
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

export function belongsToGate(record: QuestionRecord | IncompletenessRecord, featureId: string, planOnly: boolean) {
  return record.feature === featureId && (!planOnly || record.scope === 'plan');
}

// 同一の読取結果を履歴・パス衝突・ハッシュ・監視の全検査で共有する。
export function readGateInputs(
  { feature, project, questions, incompleteness, charters, draftReferences, duplicateDecisionIds, unparsed }: GateInputs, pathOf = filePaths(),
): GateInputs {
  function readFile<T>(file: SourceFile & { readonly value: T }) {
    return { path: pathOf(file), bytes: file.bytes, value: file.value };
  }
  const { plan, bytes, design } = feature;
  const current = { ...plan };
  if (Array.isArray(current.watchPaths)) current.watchPaths = current.watchPaths.slice();
  return {
    project, draftReferences, duplicateDecisionIds, unparsed, feature: { path: pathOf(feature), bytes, plan: current, design },
    questions: questions.map(readFile), incompleteness: incompleteness.map(readFile), charters: charters.map(readFile),
  };
}

export function selectGateInputs(input: GateInputs, target: GateKind | 'proof'): SelectedGateInputs {
  return selectSnapshotInputs(readGateInputs(input), target);
}

export function selectSnapshotInputs(snapshot: GateInputs, target: GateKind | 'proof'): SelectedGateInputs {
  const { feature, project } = snapshot;
  const { plan, path, bytes } = feature;
  const planOnly = target === 'gate1';
  function related({ value }: { value: QuestionRecord | IncompletenessRecord }) {
    return belongsToGate(value, plan.featureId, planOnly);
  }
  const questions = snapshot.questions.filter(related);
  const incompleteness = snapshot.incompleteness.filter(related);
  const charters = planOnly ? [] : snapshot.charters.filter(({ value }) =>
    value.feature === plan.featureId);
  // 未選択の資料との衝突も数えるが、今回の入力に関係するパスだけを拒否する。
  const counts = new Map<string, number>();
  for (const file of [feature, ...snapshot.questions, ...snapshot.incompleteness, ...snapshot.charters]) {
    const key = managedPathKey(file.path);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const [category, files] of [
    ['features', [feature]], ['questions', questions], ['incompleteness', incompleteness], ['exploratory', charters],
  ] as const) {
    for (const file of files) {
      const key = managedPathKey(file.path);
      if (counts.get(key) !== 1 || categoryOf(file.path) !== category) {
        return { inputHashes: {}, questions, incompleteness, charters };
      }
    }
  }
  const inputHashes: Record<string, string> = Object.assign(Object.create(null), {
    ...projectInputHashes(project, target),
    ...(planOnly ? { [path + '#plan']: planHash(plan) } : { [path]: sha256(bytes) }),
  });
  for (const file of [...questions, ...incompleteness, ...charters]) {
    inputHashes[file.path] = sha256(file.bytes);
  }
  return { inputHashes, questions, incompleteness, charters };
}
