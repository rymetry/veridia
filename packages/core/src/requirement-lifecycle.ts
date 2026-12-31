import {
  normalizeId,
  riskIdFor,
  type ExternalCharterFrontmatter,
  type FeatureDesign,
  type FeaturePlan,
  type IncompletenessRecord,
  type QuestionRecord,
} from '@veridia/schema';

export interface FeatureInputs {
  readonly plan: FeaturePlan;
  readonly design: FeatureDesign;
  readonly questions: readonly QuestionRecord[];
  readonly incompleteness: readonly IncompletenessRecord[];
  readonly charters: readonly ExternalCharterFrontmatter[];
}

export function extractFeatureIds(
  plan: FeaturePlan,
  design?: FeatureDesign,
  charters: readonly ExternalCharterFrontmatter[] = [],
) {
  const active = plan.requirements.flatMap(({ id }) => [id, riskIdFor(id)]);
  const retired = [
    ...(plan.retired?.requirements ?? []).flatMap((id) => [id, riskIdFor(id)]),
    ...(plan.retired?.models ?? []),
    ...(plan.retired?.defeaters ?? []),
    ...(plan.retired?.sessions ?? []),
  ];
  active.push(plan.featureId);

  const planOnlyModels = new Set(plan.formalTargets?.map((target) => target.modelId));
  for (const mode of design?.designModes ?? []) {
    if ('id' in mode) {
      active.push(mode.id);
      if (mode.mode === 'formal-z3-mr') planOnlyModels.delete(mode.id);
    }
  }
  for (const id of planOnlyModels) active.push(id);
  for (const { id } of design?.defeaters ?? []) active.push(id);
  for (const { id } of charters) active.push(id);
  if (plan.requirements.length === 0) return { active: [], retired: [...retired, ...active] };
  return { active, retired };
}

export function checkFeatureReferences(input: FeatureInputs, planOnly: boolean) {
  const { plan, questions, incompleteness } = input;
  const design = planOnly ? undefined : input.design;
  const charters = planOnly ? [] : input.charters;
  const ids = extractFeatureIds(plan, design, charters);
  const issues: { code: string; id: string }[] = [];
  const seen = new Set<string>();
  for (const id of [...ids.active, ...ids.retired]) {
    const key = normalizeId(id);
    if (seen.has(key)) issues.push({ code: 'duplicate_id', id });
    seen.add(key);
  }
  const active = new Set(ids.active);
  const retired = new Set(ids.retired);
  function check(refs?: readonly string[], historical = false) {
    for (const id of refs ?? []) {
      if (active.has(id)) continue;
      if (!retired.has(id)) issues.push({ code: 'undefined_reference', id });
      else if (!historical) issues.push({ code: 'retired_reference', id });
    }
  }
  check(plan.lightBrief?.requirements);
  for (const target of plan.formalTargets ?? []) check(target.requirements);
  for (const question of questions) check(question.requirements, question.status === 'answered');
  for (const entry of incompleteness) {
    check(entry.requirements, entry.status === 'closed');
    check(entry.defeaters, entry.status === 'closed');
  }
  for (const defeater of design?.defeaters ?? []) check(defeater.requirements);
  for (const mode of [...(design?.designModes ?? []), ...charters]) {
    if ('externalCharter' in mode) {
      check([mode.externalCharter]);
    } else {
      check(mode.requirements);
      check(mode.risks);
    }
  }
  return issues;
}
