import { rm } from 'node:fs/promises';
import { expect, onTestFinished, test } from 'vitest';
import { calculateReview, openArtifactReader, readReviewInput, type GateSnapshot } from '../src/index.ts';
import { approval, withFeature } from './gate-approval-fixtures.ts';
import { decision, featureText, file, now, plan, project, question, snapshot, waiver } from './gate-fixtures.ts';
import { put, workspaceWith, type Files } from './workspace.ts';

const gates = ['gate1', 'gate2', 'gate1+2'] as const;
const featurePath = snapshot.feature.path;
const otherPath = 'qa/features/other.yaml';
const questionPath = 'qa/questions/Q-answer.yaml';
const waiverPath = 'qa/incompleteness/INC-waiver.yaml';
const foreignDecisionPath = 'qa/decisions/GATE1-other.yaml';
const foreignQuestionPath = 'qa/questions/Q-other.yaml';
const foreignWaiverPath = 'qa/incompleteness/INC-other.yaml';

const first = { ...approval(snapshot, 'gate1', 1), id: 'GATE1-first' };
const second = approval({ ...snapshot, decisions: [first] }, 'gate2', 2);
const draftDesign = { [featurePath]: JSON.stringify({ ...JSON.parse(featureText), designModes: 'draft' }) };
const other = featureText.replace(plan.featureId, 'FEAT-other').replace('REQ-a', 'REQ-b');
const approvedFiles = {
  'qa/project.yaml': JSON.stringify(project), [featurePath]: featureText, [otherPath]: other,
  'src/order.ts': 'register()',
  'qa/decisions/GATE1-first.yaml': JSON.stringify(first), 'qa/decisions/GATE2-2.yaml': JSON.stringify(second),
};

const unverified = { validity: 'unverified', issues: [] };
const designProblem = { path: featurePath, pointer: '/designModes' };

async function setup(files: Files) {
  const cwd = await workspaceWith(files);
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  async function review(gate: typeof gates[number]) {
    const input = await readReviewInput(await openArtifactReader(cwd), { cwd, env: {}, gate, featureId: plan.featureId });
    return calculateReview(input, now);
  }
  return { cwd, review };
}

function source<T>(path: string, value: T) {
  return { ...file(path, JSON.stringify(value)), value };
}

function unsupported(path: string, line = 1) {
  return {
    code: 'unsupported_schema_version', path, pointer: '/schemaVersion', line,
    message: 'schemaVersion は 1 である必要があります',
  };
}

type Result = Awaited<ReturnType<Awaited<ReturnType<typeof setup>>['review']>>;

/** 決裁が未読のとき、前回の承認も現在の監視範囲も確定しない。 */
function withheld(result: Result, gate: typeof gates[number]) {
  expect.soft(result.previous?.gate1).toMatchObject(unverified);
  if (gate !== 'gate1') {
    expect.soft(result.previous?.gate2).toMatchObject(unverified);
    expect.soft(result.watch).toStrictEqual({ ok: false, reason: 'paths_unknown' });
  }
  expect.soft(result.comparison?.inputs).toBe('unavailable');
  expect.soft(result.prerequisiteDecisionId).toBeUndefined();
  expect.soft(result).not.toHaveProperty('reviewHash');
}

/** 参照先の重複だけを理由に前回の承認が失効し、設計の承認には前提の失効が加わる。設計を読めなければ計画の承認だけを示す。 */
function dropped(result: Result, gate: typeof gates[number], designRead: boolean, target: string, duplicate: object) {
  const reviewsDesign = gate !== 'gate1';
  const issue = { code: 'duplicate_id', id: target };
  const stale = (...issues: object[]) => expect.objectContaining({ validity: 'stale', issues });
  expect.soft(result.gate).toBe(gate);
  expect.soft(result.previous).toStrictEqual({
    gate1: stale(issue),
    ...(reviewsDesign && designRead && { gate2: stale(issue, { code: 'prerequisite_changed' }) }),
  });
  const unreadDesign = reviewsDesign && !designRead;
  expect.soft(result.diagnostics).toHaveLength(unreadDesign ? 2 : 1);
  expect.soft(result.diagnostics).toContainEqual(duplicate);
  if (unreadDesign) expect.soft(result.diagnostics).toContainEqual(expect.objectContaining(designProblem));
  expect.soft(result.comparison?.inputs).toBe('unavailable');
  expect.soft(result.prerequisiteDecisionId).toBeUndefined();
  expect.soft(result).not.toHaveProperty('reviewHash');
}

const versions = [
  ['2', 2], ['0', 0], ['"1"', '1'], ['null', null], ['(omitted)', undefined],
] as const;
const foreignDecision = { ...decision('gate1', 9), feature: 'FEAT-other', outcome: 'rejected' };
const foreignDesign = { ...foreignDecision, gate: 'gate2', id: 'GATE2-other' };

test.each(versions.flatMap(([version, schemaVersion]) => ([
  ['the same ID', { ...foreignDecision, id: first.id }],
  ['an ID differing only in case', { ...foreignDecision, id: 'GATE1-FIRST' }],
  ['a prerequisite owned by the target', { ...foreignDesign, prerequisiteDecisionId: first.id }],
  ['a prerequisite on a plan decision', { ...foreignDecision, prerequisiteDecisionId: first.id }],
  ['a prerequisite in a list', { ...foreignDesign, prerequisiteDecisionId: [first.id] }],
] as const).map(([name, record]) => ({ version, schemaVersion, name, record }))))(
  'withholds approval while a foreign decision of version $version has $name', async ({ schemaVersion, record }) => {
    const { cwd, review } = await setup({
      ...approvedFiles, [foreignDecisionPath]: JSON.stringify({ ...record, schemaVersion }),
    });
    for (const gate of gates) {
      const result = await review(gate);
      expect.soft(result.diagnostics).toStrictEqual([unsupported(foreignDecisionPath)]);
      withheld(result, gate);
    }

    await put(cwd, draftDesign);
    for (const gate of ['gate2', 'gate1+2'] as const) {
      const partial = await review(gate);
      expect.soft(partial.diagnostics).toHaveLength(2);
      expect.soft(partial.diagnostics).toContainEqual(unsupported(foreignDecisionPath));
      expect.soft(partial.diagnostics).toContainEqual(expect.objectContaining(designProblem));
      expect.soft(partial.previous).toMatchObject({ gate1: unverified });
      expect.soft(partial.comparison?.inputs).toBe('unavailable');
      expect.soft(partial.prerequisiteDecisionId).toBeUndefined();
      expect.soft(partial).not.toHaveProperty('reviewHash');
    }
  },
);

const third = other.replace('FEAT-other', 'FEAT-third').replace('REQ-b', 'REQ-c');
test.each([
  ['a valid decision', { [foreignDecisionPath]: JSON.stringify(foreignDecision) }],
  ['an invalid decision', { [foreignDecisionPath]: JSON.stringify({ ...foreignDecision, decidedBy: '' }) }],
  ['an unfinished question', {
    [foreignQuestionPath]: JSON.stringify({ ...question, id: 'Q-other', feature: 'FEAT-other', answer: '' }),
  }],
  ['an unfinished waiver', {
    [foreignWaiverPath]: JSON.stringify({ ...waiver, id: 'INC-other', feature: 'FEAT-other', status: 'draft' }),
  }],
  ['a duplicate between two other features', {
    'qa/features/third.yaml': third,
    [foreignQuestionPath]: JSON.stringify({ ...question, id: 'Q-other', feature: 'FEAT-other', answer: '' }),
    'qa/questions/Q-third.yaml': JSON.stringify({ ...question, id: 'Q-OTHER', feature: 'FEAT-third' }),
  }],
] as const)('ignores %s that neither collides with nor refers to the target', async (_, files) => {
  const { cwd, review } = await setup(approvedFiles);
  const before = new Map<string, Result>();
  for (const gate of gates) {
    const result = await review(gate);
    expect(result.diagnostics).toStrictEqual([]);
    expect(result.previous?.gate1).toMatchObject({ validity: 'valid', issues: [] });
    if (gate !== 'gate1') expect(result.previous?.gate2).toMatchObject({ validity: 'valid', issues: [] });
    expect(result.reviewHash).toBeDefined();
    before.set(gate, result);
  }
  await put(cwd, files);
  for (const gate of gates) expect(await review(gate)).toStrictEqual(before.get(gate));

  await put(cwd, draftDesign);
  const partial = await review('gate2');
  expect(partial.diagnostics).toMatchObject([designProblem]);
  expect(partial.previous).toStrictEqual({ gate1: { validity: 'valid', decision: first, issues: [] } });
});

test.each([
  ['a question of another feature', foreignQuestionPath, { ...question, id: 'Q-other', feature: 'FEAT-other' }],
  ['a waiver of another feature', foreignWaiverPath, { ...waiver, id: 'INC-other', feature: 'FEAT-other' }],
  ['a design question of the target', 'qa/questions/Q-design.yaml', { ...question, id: 'Q-design', scope: 'design' }],
  ['a design waiver of the target', 'qa/incompleteness/INC-design.yaml', { ...waiver, id: 'INC-design', scope: 'design' }],
])('requires a schema version on %s before reading it as unrelated to the plan', async (_, path, record) => {
  const { cwd, review } = await setup({
    ...approvedFiles, [path]: JSON.stringify({ ...record, schemaVersion: undefined }),
  });
  for (const gate of gates) {
    const result = await review(gate);
    expect.soft(result.diagnostics).toStrictEqual([unsupported(path)]);
    expect.soft(result.previous?.gate1).toMatchObject(unverified);
    expect.soft(result.comparison?.inputs).toBe('unavailable');
    expect.soft(result.prerequisiteDecisionId).toBeUndefined();
    expect.soft(result).not.toHaveProperty('reviewHash');
  }
  await put(cwd, { [path]: JSON.stringify(record) });
  const planning = await review('gate1');
  expect(planning.previous?.gate1).toMatchObject({ validity: 'valid', issues: [] });
  expect(planning.reviewHash).toBeDefined();
});

test('holds only the design for a foreign charter without a schema version', async () => {
  const path = 'qa/exploratory/other.md';
  const charter = { id: 'SES-other', feature: 'FEAT-other', requirements: ['REQ-b'], risks: ['RISK-REQ-b'] };
  const { review } = await setup({ ...approvedFiles, [path]: '---\n' + JSON.stringify(charter) + '\n---\n探索' });
  const design = await review('gate2');
  expect(design.diagnostics).toStrictEqual([unsupported(path, 2)]);
  expect(design.previous?.gate1).toMatchObject({ validity: 'valid', issues: [] });
  expect(design.previous?.gate2).toMatchObject(unverified);
  expect(design.comparison?.inputs).toBe('unavailable');
  expect(design).not.toHaveProperty('reviewHash');
  const planning = await review('gate1');
  expect(planning.diagnostics).toStrictEqual([]);
  expect(planning.reviewHash).toBeDefined();
});

test.each([2, undefined])('does not report the records of a feature whose plan has version %s as orphaned', async schemaVersion => {
  const { review } = await setup({
    ...approvedFiles, [otherPath]: JSON.stringify({ ...JSON.parse(other), schemaVersion }),
    [foreignQuestionPath]: JSON.stringify({ ...question, id: 'Q-other', feature: 'FEAT-other' }),
  });
  for (const gate of gates) {
    const result = await review(gate);
    expect(result.diagnostics).toStrictEqual([unsupported(otherPath)]);
    expect(result.previous?.gate1).toMatchObject({ validity: 'valid', issues: [] });
    expect(result).not.toHaveProperty('reviewHash');
  }
});

test.each([
  ['null', 'null'], ['a list', '[1, FEAT-other]'], ['a string', 'FEAT-other'], ['a number', '1'],
])('rejects records consisting only of %s without failing', async (_, text) => {
  for (const path of [foreignDecisionPath, foreignQuestionPath, 'qa/features/draft.yaml']) {
    const { review } = await setup({ ...approvedFiles, [path]: text });
    for (const gate of gates) {
      const reviewed = review(gate);
      await expect(reviewed).resolves.toMatchObject({ diagnostics: [{ code: 'invalid_value', path, pointer: '', line: 1 }] });
      expect(await reviewed).not.toHaveProperty('reviewHash');
    }
  }
});

const documented: GateSnapshot = {
  ...snapshot, questions: [source(questionPath, question)], incompleteness: [source(waiverPath, waiver)],
};
const documentedFiles = {
  ...approvedFiles, [questionPath]: JSON.stringify(question), [waiverPath]: JSON.stringify(waiver),
};

function recorded(input: GateSnapshot, references: object) {
  const planning = { ...approval(input, 'gate1', 1), id: first.id, ...references };
  const design = { ...approval({ ...input, decisions: [planning] }, 'gate2', 2), ...references };
  return {
    'qa/decisions/GATE1-first.yaml': JSON.stringify(planning), 'qa/decisions/GATE2-2.yaml': JSON.stringify(design),
  };
}

// 重複の診断はパス順で後の資料に付く。質問では別機能の資料が後、台帳では先になる。
const collisions = [...[question.id, 'Q-ANSWER'].map(id => ({
  id, target: question.id, path: foreignQuestionPath, record: question, flaw: { answer: '' },
  reported: { path: foreignQuestionPath, message: `識別子 ${id} は ${questionPath} で既に定義されています` },
})), ...[waiver.id, 'INC-WAIVER'].map(id => ({
  id, target: waiver.id, path: foreignWaiverPath, record: waiver, flaw: { status: 'draft' },
  reported: { path: waiverPath, message: `識別子 ${waiver.id} は ${foreignWaiverPath} で既に定義されています` },
}))];

test.each(collisions.flatMap(item => [
  { ...item, link: 'explicit references', references: { questions: [question.id], incompleteness: [waiver.id] } },
  { ...item, link: 'input hashes only', references: {} },
]))('drops approvals with $link when an invalid foreign record claims $id', async ({ target, path, record, flaw, id, references, reported }) => {
  const { cwd, review } = await setup({ ...documentedFiles, ...recorded(documented, references) });
  for (const gate of gates) {
    const before = await review(gate);
    expect(before.previous?.gate1).toMatchObject({ validity: 'valid', issues: [] });
    if (gate !== 'gate1') expect(before.previous?.gate2).toMatchObject({ validity: 'valid', issues: [] });
    expect(before.reviewHash).toBeDefined();
  }

  const duplicate = { code: 'duplicate_id', pointer: '/id', line: 1, ...reported };
  const foreign = { ...record, id, feature: 'FEAT-other' };
  async function inspect() {
    const results: Result[] = [];
    for (const design of [{ [featurePath]: featureText }, draftDesign]) {
      await put(cwd, design);
      for (const gate of gates) results.push(await review(gate));
    }
    return results;
  }
  await put(cwd, { [path]: JSON.stringify({ ...foreign, ...flaw }) });
  const unfinished = await inspect();
  expect(unfinished).toHaveLength(6);
  for (const [index, result] of unfinished.entries()) {
    dropped(result, gates[index % gates.length]!, index < gates.length, target, duplicate);
  }

  // 別機能の記入漏れを直しても、重複が残る限り同じ判定になる。
  await put(cwd, { [path]: JSON.stringify(foreign) });
  expect(await inspect()).toStrictEqual(unfinished);
});

// 別機能との設計の定義の衝突は、設計を含むレビューだけが扱う。
test('drops approvals referring to a defeater of another feature only when reviewing the design', async () => {
  const defeater = { id: 'DEF-shared', requirements: ['REQ-a'], doubt: '再注文' };
  const challenged = withFeature(snapshot, { defeaters: [defeater] });
  const text = Buffer.from(challenged.feature.bytes).toString();
  const { cwd, review } = await setup({
    ...approvedFiles, [featurePath]: text, ...recorded(challenged, { defeaters: [defeater.id] }),
  });
  const planning = await review('gate1');
  expect(planning.diagnostics).toStrictEqual([]);
  expect(planning.previous?.gate1).toMatchObject({ validity: 'valid', issues: [] });
  expect(planning.reviewHash).toBeDefined();
  const design = await review('gate2');
  expect(design.previous).toMatchObject({ gate1: { validity: 'valid', issues: [] }, gate2: { validity: 'valid', issues: [] } });
  expect(design.comparison?.inputs).toBe('match');
  expect(design.prerequisiteDecisionId).toBe(first.id);
  expect(design.reviewHash).toBeDefined();

  await put(cwd, { [otherPath]: JSON.stringify({
    ...JSON.parse(other), defeaters: [{ ...defeater, id: 'DEF-SHARED', requirements: ['REQ-b'] }],
  }) });
  const duplicate = {
    code: 'duplicate_id', path: otherPath, pointer: '/defeaters/0/id', line: 1,
    message: `識別子 DEF-SHARED は ${featurePath} で既に定義されています`,
  };
  for (const designRead of [true, false]) {
    await put(cwd, { [featurePath]: designRead ? text : JSON.stringify({ ...JSON.parse(text), designModes: 'draft' }) });
    expect(await review('gate1')).toStrictEqual(planning);
    for (const gate of ['gate2', 'gate1+2'] as const) dropped(await review(gate), gate, designRead, defeater.id, duplicate);
  }
});
