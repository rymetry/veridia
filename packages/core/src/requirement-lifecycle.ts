import {
  isValidId,
  normalizeId,
  riskIdFor,
  type DecisionRecord,
  type ExternalCharterFrontmatter,
  type FeatureDesign,
  type FeaturePlan,
  type IncompletenessRecord,
  type QuestionRecord,
} from '@veridia/schema';
import type { GateIssue } from './gate-issue.ts';

export interface FeatureInputs {
  readonly plan: FeaturePlan;
  readonly design: FeatureDesign;
  readonly questions: readonly QuestionRecord[];
  readonly incompleteness: readonly IncompletenessRecord[];
  readonly charters: readonly ExternalCharterFrontmatter[];
}

export interface FeatureDefinition {
  readonly id: string;
  // 廃止済みセッションには宣言の内外が残らない。
  readonly kind: 'requirement' | 'risk' | 'feature' | 'model' | 'defeater'
    | 'inlineSession' | 'externalSession' | 'session';
  readonly retired: boolean;
}

export interface FeatureIds {
  readonly definitions: readonly FeatureDefinition[];
  readonly active: readonly string[];
  readonly retired: readonly string[];
}

type RiskEnvelope = Pick<ExternalCharterFrontmatter, 'id' | 'requirements' | 'risks'>;

export function extractFeatureIds(
  plan: FeaturePlan,
  design?: FeatureDesign,
  charters: readonly ExternalCharterFrontmatter[] = [],
): FeatureIds {
  const active: FeatureDefinition[] = [];
  const historical: FeatureDefinition[] = [];
  const archived = plan.requirements.length === 0;
  function define(id: string, kind: FeatureDefinition['kind'], retired = archived) {
    (retired ? historical : active).push({ id, kind, retired });
  }
  for (const id of plan.retired?.requirements ?? []) {
    define(id, 'requirement', true);
    define(riskIdFor(id), 'risk', true);
  }
  for (const id of plan.retired?.models ?? []) define(id, 'model', true);
  for (const id of plan.retired?.defeaters ?? []) define(id, 'defeater', true);
  for (const id of plan.retired?.sessions ?? []) define(id, 'session', true);

  for (const { id } of plan.requirements) {
    define(id, 'requirement');
    define(riskIdFor(id), 'risk');
  }
  define(plan.featureId, 'feature');

  const planOnlyModels = new Set(plan.formalTargets?.map((target) => target.modelId));
  for (const mode of design?.designModes ?? []) {
    if ('id' in mode) {
      define(mode.id, mode.mode === 'exploratory-sbtm' ? 'inlineSession' : 'model');
      if (mode.mode === 'formal-z3-mr') planOnlyModels.delete(mode.id);
    }
  }
  for (const id of planOnlyModels) define(id, 'model');
  for (const { id } of design?.defeaters ?? []) define(id, 'defeater');
  for (const { id } of charters) define(id, 'externalSession');
  return {
    active: active.map(({ id }) => id),
    retired: historical.map(({ id }) => id),
    definitions: [...active, ...historical],
  };
}

export function consistentEnvelope({ requirements, risks }: RiskEnvelope): boolean {
  const expected = new Set(requirements.map(riskIdFor));
  const actual = new Set(risks);
  return expected.size === actual.size && [...expected].every(risk => actual.has(risk));
}

// 定義は大小文字を無視して一意、参照は完全一致。両立できない表記は定義の復元を待たずに分かる。
export function consistentReferences(
  { questions, incompleteness, charters }: Pick<FeatureInputs, 'questions' | 'incompleteness' | 'charters'>,
  targets: DecisionRecord['formalTargets'], record: DecisionRecord, prerequisite?: DecisionRecord,
) {
  const ids = new Set<string>(record.defeaters);
  prerequisite?.defeaters?.forEach(id => ids.add(id));
  targets?.forEach(target => target.requirements.forEach(id => ids.add(id)));
  for (const item of [...questions, ...incompleteness, ...charters]) {
    item.requirements?.forEach(id => ids.add(id));
  }
  for (const entry of incompleteness) entry.defeaters?.forEach(id => ids.add(id));
  return new Set(Array.from(ids, normalizeId)).size === ids.size;
}

export function checkFeatureReferences(
  input: Omit<FeatureInputs, 'design'> & { design: FeatureDesign | undefined }, planOnly: boolean,
  foreignSessions?: ReadonlyMap<string, string | null>,
) {
  const { plan } = input;
  const archived = !plan.requirements.length;
  const design = planOnly ? undefined : input.design;
  const { definitions } = extractFeatureIds(plan, design, planOnly ? undefined : input.charters);
  const issues: GateIssue[] = [];
  const charterIssues: GateIssue[] = [];
  const seen = new Set<string>();
  const byId = new Map<string, FeatureDefinition>();
  for (const definition of definitions) {
    const { id } = definition;
    const key = normalizeId(id);
    if (seen.has(key) || (design && foreignSessions?.has(key))) issues.push({ code: 'duplicate_id', id });
    seen.add(key);
    if (!byId.has(id)) byId.set(id, definition);
  }

  function check(refs: readonly string[] | undefined, historical: boolean) {
    for (const id of refs ?? []) {
      const target = byId.get(id);
      if (!target) issues.push({ code: 'undefined_reference', id });
      else if (target.retired && !historical) issues.push({ code: 'retired_reference', id });
    }
  }
  check(plan.lightBrief?.requirements, archived);
  for (const target of plan.formalTargets ?? []) check(target.requirements, archived);
  for (const question of input.questions) {
    check(question.requirements, question.status === 'answered');
  }
  for (const entry of input.incompleteness) {
    check(entry.requirements, entry.status === 'closed');
    if (design) check(entry.defeaters, entry.status === 'closed');
  }
  for (const defeater of design?.defeaters ?? []) {
    check(defeater.requirements, archived || defeater.resolution === 'resolved_by_spec_update');
  }

  function envelope({ id, requirements, risks }: RiskEnvelope) {
    const before = issues.length;
    check(requirements, archived);
    check(risks, archived);
    if (issues.length !== before) return;
    if (!consistentEnvelope({ id, requirements, risks })) {
      issues.push({ code: 'traceability_bypass', id });
    }
  }
  if (!design) {
    for (const charter of input.charters) envelope(charter);
    return { issues, charterIssues };
  }
  const inline = new Set(Object.keys(design.exploratoryCharters ?? {}));
  const external = new Set<string>();
  let structured = false;
  for (const mode of design.designModes ?? []) {
    if ('externalCharter' in mode) {
      const id = mode.externalCharter;
      external.add(id);
      // 外部ファイルを復元できなくても、機能内の宣言と同名の ID は判別できる。
      const key = normalizeId(id);
      if (seen.has(key)) check([id], archived);
      else {
        const foreign = foreignSessions?.get(key);
        const code = foreign === null ? 'duplicate_id' : foreign === id ? 'foreign_reference' : 'undefined_reference';
        charterIssues.push({ code, id });
      }
      if (byId.get(id)?.kind === 'inlineSession') issues.push({ code: 'traceability_bypass', id });
      continue;
    }
    envelope(mode);
    const { id } = mode;
    if (mode.mode === 'structured-model') {
      structured = true;
      if (!design.structuredModel) issues.push({ code: 'design_model_missing', id });
    } else if (mode.mode === 'exploratory-sbtm' && !inline.delete(id)) {
      issues.push({ code: 'design_model_missing', id });
    }
  }
  if (design.structuredModel && !structured) {
    issues.push({ code: 'undeclared_design_model', id: plan.featureId });
  }
  for (const id of inline) issues.push({ code: 'undeclared_design_model', id });
  for (const charter of input.charters) {
    if (!external.has(charter.id)) issues.push({ code: 'undeclared_design_model', id: charter.id });
    envelope(charter);
  }
  return { issues, charterIssues };
}

export function decisionReferenceChecker(
  { plan, design, questions, incompleteness, charters }: FeatureInputs,
  drafts: readonly Pick<QuestionRecord, 'id' | 'feature'>[] = [], categoriesWithUnknownOwners: ReadonlySet<string> = new Set(),
  duplicateIds?: readonly string[],
) {
  // 重複判定だけは大文字小文字を区別しない。同名の参照先を列挙順で選ばない。
  const foreignSessions = new Map<string, string | null>();
  for (const { id, feature } of charters) {
    if (feature === plan.featureId) continue;
    const key = normalizeId(id);
    foreignSessions.set(key, foreignSessions.has(key) ? null : id);
  }
  const owners = new Map<string, Pick<QuestionRecord, 'id' | 'feature'> | null>();
  duplicateIds?.forEach(id => owners.set(normalizeId(id), null));
  function define(id: string, feature: string) {
    const key = normalizeId(id);
    owners.set(key, owners.has(key) ? null : { id, feature });
  }
  for (const q of questions) define(q.id, q.feature);
  for (const inc of incompleteness) define(inc.id, inc.feature);
  for (const { id, feature } of drafts) define(id, feature);
  design.defeaters?.forEach(({ id }) => define(id, plan.featureId));
  // 決裁は履歴なので、廃止済みの Defeater も参照できる。
  plan.retired?.defeaters?.forEach((id) => define(id, plan.featureId));

  function duplicates({ questions, incompleteness }: Pick<FeatureInputs, 'questions' | 'incompleteness'>) {
    const conflicts = new Map<string, GateIssue>();
    for (const group of [questions, incompleteness]) {
      for (const id of group.map(item => item.id).sort()) {
        const key = normalizeId(id);
        if (owners.get(key) === null && !conflicts.has(key)) conflicts.set(key, { code: 'duplicate_id', id });
      }
    }
    return [...conflicts.values()];
  }

  function references(record: DecisionRecord) {
    const issues: GateIssue[] = [];
    const duplicateDocuments = new Set<string>();
    function check(kind: 'question' | 'incompleteness' | 'defeater', field: 'questions' | 'incompleteness' | 'defeaters') {
      for (const id of record[field] ?? []) {
        const key = normalizeId(id);
        const owner = owners.get(key);
        if (!isValidId(id, kind)) issues.push({ code: 'traceability_bypass', id });
        else if (owner === null) {
          issues.push({ code: 'duplicate_id', id });
          if (kind !== 'defeater') duplicateDocuments.add(key);
        } else if (owner ? owner.id !== id : !categoriesWithUnknownOwners.has(field)) issues.push({ code: 'undefined_reference', id });
        else if (owner && owner.feature !== record.feature) issues.push({ code: 'foreign_reference', id });
      }
    }
    check('question', 'questions');
    check('incompleteness', 'incompleteness');
    check('defeater', 'defeaters');
    return { issues, duplicateDocuments };
  }
  return { references, duplicates, foreignSessions };
}
