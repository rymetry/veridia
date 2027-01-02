import { rm } from 'node:fs/promises';
import { expect, onTestFinished, test } from 'vitest';
import { extractFile, reviewReferences, scanSources } from '../src/check-workspace.ts';
import { answerHash, calculateReview, checkWorkspace, openArtifactReader, readReviewInput, type ReviewRequest } from '../src/index.ts';
import { approval, downgrade, watched, withFeature } from './gate-approval-fixtures.ts';
import { decision, featureText, file, hash, now, plan, project, question, snapshot, waiver } from './gate-fixtures.ts';
import { everything, put, workspaceWith, type Files } from './workspace.ts';

const featurePath = 'qa/features/order.yaml';
const questionPath = 'qa/questions/Q-answer.yaml';
const waiverPath = 'qa/incompleteness/INC-waiver.yaml';
const charterPath = 'qa/exploratory/test.md';
const charter = { schemaVersion: 1, id: 'SES-test', feature: plan.featureId, requirements: ['REQ-a'], risks: ['RISK-REQ-a'] };
const design = { designModes: [{ mode: 'exploratory-sbtm', externalCharter: charter.id }] };
const base = {
  'qa/project.yaml': JSON.stringify(project),
  [featurePath]: featureText,
  [questionPath]: JSON.stringify(question),
};
const answer = { path: questionPath, ...question, answerHash: answerHash(question) };

async function setup(files: Files) {
  const cwd = await workspaceWith(files);
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const reader = await openArtifactReader(cwd);
  async function review(gate: ReviewRequest['gate'], time = now) {
    const input = await readReviewInput(reader, { cwd, env: {}, gate, featureId: plan.featureId });
    return calculateReview(input, time);
  }
  return { cwd, review };
}

test('reads only the selected plan even with unfinished design records and other features', async () => {
  const { cwd, review } = await setup(base);
  const expected = await review('gate1');
  expect(expected.reviewHash).toBeDefined();
  await put(cwd, {
    [featurePath]: JSON.stringify({ ...JSON.parse(featureText), designModes: 'unfinished' }),
    [charterPath]: '---\ntitle: [\n---\n',
    'qa/questions/Q-draft.yaml': JSON.stringify({ ...question, id: 'Q-draft', scope: 'design', answer: '' }),
    [waiverPath]: JSON.stringify({ ...waiver, scope: 'design', status: 'draft' }),
    'qa/features/other.yaml': JSON.stringify({ schemaVersion: 1, featureId: 'FEAT-other', title: 0 }),
    'qa/features/second.yaml': featureText.replace('FEAT-order', 'FEAT-second').replace('REQ-a', 'REQ-second'),
    'qa/questions/Q-other.yaml': JSON.stringify({ schemaVersion: 1, feature: 'FEAT-other', question: 3 }),
    'qa/defects/unfinished': 'draft',
    'qa/generated/invalid': 'generated',
  });
  expect(await review('gate1')).toStrictEqual(expected);
  const blocked = await review('gate1+2');
  expect(new Set(blocked.diagnostics.map(d => d.path))).toEqual(new Set([
    featurePath, charterPath, waiverPath, 'qa/questions/Q-draft.yaml',
  ]));
  expect(blocked.questions).toStrictEqual([answer]);
  expect(blocked).not.toHaveProperty('reviewHash');
});

test('reads charter frontmatter and binds the text, waiver and deadline when recalculating', async () => {
  const frontmatter = '---\n' + JSON.stringify(charter) + '\n---\n';
  const { cwd, review } = await setup({
    ...base,
    [featurePath]: JSON.stringify({ ...JSON.parse(featureText), ...design }),
    [waiverPath]: JSON.stringify(waiver),
    [charterPath]: frontmatter + '購入の流れを確認',
  });
  const before = await review('gate1+2');
  expect(before.charters).toStrictEqual([{ path: charterPath, ...charter }]);
  expect(before.incompleteness).toStrictEqual([{ path: waiverPath, ...waiver }]);
  expect(before.reviewHash).toBeDefined();
  await put(cwd, { [charterPath]: frontmatter + '返品も確認' });
  const after = await review('gate1+2');
  expect(after.reviewHash).toBeDefined();
  expect(after.reviewHash).not.toBe(before.reviewHash);
  const expired = await review('gate1+2', Date.parse(waiver.revisitAt));
  expect(expired.issues).toContainEqual({ code: 'revisit_at_due', id: waiver.id });
  expect(expired).not.toHaveProperty('reviewHash');
});

test('checks inline charter numbers before approval without blocking the plan', async () => {
  const mode = { mode: 'exploratory-sbtm', id: 'SES-1', requirements: ['REQ-a'], risks: ['RISK-REQ-a'] };
  const feature = {
    ...JSON.parse(featureText), designModes: [mode], exploratoryCharters: { 'SES-1': { 'a/b~': [0, 1] } },
  };
  const text = JSON.stringify(feature);
  const { cwd, review } = await setup({ ...base, [featurePath]: text });
  const before = await review('gate1');
  expect(before.reviewHash).toBeDefined();
  const valid = await review('gate1+2');
  expect(valid.reviewHash).toBeDefined();
  expect(valid.design?.exploratoryCharters).toStrictEqual(feature.exploratoryCharters);

  await put(cwd, { [featurePath]: text.replace('[0,1]', '[0.5,9007199254740992,.nan,.inf]') });
  const expected = [0, 1, 2, 3].map(index => ({
    code: 'invalid_value', pointer: '/exploratoryCharters/SES-1/a~1b~0/' + index, path: featurePath, line: 1,
    message: 'モデルの数値は安全整数にのみ対応しています',
  }));
  const check = await checkWorkspace(await openArtifactReader(cwd), { scope: plan.featureId });
  expect.soft(check.diagnostics.filter(d => d.pointer.startsWith('/exploratoryCharters'))).toStrictEqual(expected);
  for (const gate of ['gate2', 'gate1+2'] as const) {
    const blocked = await review(gate);
    expect.soft(blocked.diagnostics).toStrictEqual(expected);
    expect.soft(blocked).not.toHaveProperty('design');
    expect.soft(blocked).not.toHaveProperty('reviewHash');
  }
  expect(await review('gate1')).toStrictEqual(before);
});

test('reports an absent feature and a missing project separately without writing', async () => {
  const missing = await setup({
    'qa/project.yaml': JSON.stringify(project),
    [questionPath]: JSON.stringify({ ...question, feature: 'FEAT-other' }),
  });
  await expect(missing.review('gate1')).rejects.toMatchObject({ code: 'FEATURE_NOT_FOUND', message: '機能 FEAT-order が見つかりません' });
  const { cwd, review } = await setup({ [featurePath]: featureText, [questionPath]: JSON.stringify(question) });
  const before = await everything(cwd);
  const rejected = await review('gate1');
  expect(rejected.diagnostics).toMatchObject([{ code: 'project_missing', path: 'qa/project.yaml' }]);
  expect(rejected.questions).toStrictEqual([answer]);
  expect(rejected).not.toHaveProperty('reviewHash');
  expect(await everything(cwd)).toStrictEqual(before);
});

test('rejects ambiguous IDs, invalid references and unreadable records while keeping readable answers', async () => {
  const copy = 'qa/features/second.yaml';
  const bad = 'qa/decisions/GATE1-pending.yaml';
  const unowned = 'qa/questions/Q-malformed.yaml';
  const { cwd, review } = await setup({
    ...base,
    [copy]: JSON.stringify({ ...JSON.parse(featureText.replace('REQ-a', 'REQ-second')), featureId: 'FEAT-Order' }, null, 2),
    [bad]: 'schemaVersion: 1\nfeature: FEAT-order\n',
    [unowned]: 'schemaVersion: [',
    [charterPath]: '---\nschemaVersion: 1\n---\n',
  });
  const before = await everything(cwd);
  const rejected = await review('gate1');
  expect(rejected.diagnostics.filter(d => d.code === 'duplicate_id')).toHaveLength(1);
  expect(rejected.diagnostics).toContainEqual(expect.objectContaining({
    code: 'duplicate_id', path: copy, pointer: '/featureId', line: 3, message: '識別子 FEAT-Order は qa/features/order.yaml で既に定義されています',
  }));
  expect(rejected.diagnostics).toContainEqual(expect.objectContaining({ code: 'yaml_syntax', path: unowned, pointer: '' }));
  expect(new Set(rejected.diagnostics.map(d => d.path))).toEqual(new Set([copy, bad, unowned]));
  expect(rejected.questions).toStrictEqual([answer]);
  expect(rejected).not.toHaveProperty('reviewHash');
  expect(await everything(cwd)).toStrictEqual(before);
});

test('keeps code and design questions out of Gate 1 and rejects incomplete plan answers', async () => {
  const { cwd } = await setup({
    ...base, 'src/code.ts': 'export {}',
    'qa/questions/Q-design.yaml': JSON.stringify({ ...question, scope: 'design', id: 'Q-design' }),
  });
  const reader = await openArtifactReader(cwd);
  const request = { cwd, env: {}, gate: 'gate1', featureId: plan.featureId } as const;
  const input = await readReviewInput(reader, request);
  expect(input.snapshot?.watch).toStrictEqual({ environment: { kind: 'unknown' }, files: 'unavailable' });
  expect(input.snapshot?.unparsed).toStrictEqual([]);
  expect(calculateReview(input, now).questions).toStrictEqual([answer]);
  const draft = JSON.stringify({ ...question, answer: '' });
  await put(cwd, { [questionPath]: draft });
  const invalid = await readReviewInput(reader, request);
  expect(invalid.snapshot?.unparsed).toStrictEqual([{
    path: questionPath, sha256: hash(draft), category: 'questions', ownerFeatureId: plan.featureId, scope: 'plan',
  }]);
  const failed = calculateReview(invalid, now);
  expect(failed.diagnostics).toMatchObject([{ path: questionPath, pointer: '/answer', line: 1 }]);
  expect(failed).not.toHaveProperty('reviewHash');
});

test('keeps the version of an answer after the target feature disappears', async () => {
  const { review } = await setup({ 'qa/project.yaml': JSON.stringify(project), [questionPath]: JSON.stringify(question, null, 2) });
  const result = await review('gate1');
  expect(result.diagnostics).toStrictEqual([{
    code: 'undefined_reference', path: questionPath, pointer: '/feature', line: 4,
    message: '機能 FEAT-order が見つかりません',
  }]);
  expect(result.questions).toStrictEqual([answer]);
  expect(result).not.toHaveProperty('reviewHash');
});

test('does not require a tidy design directory for a plan review', async () => {
  const draft = 'qa/exploratory/notes.md.bak';
  const { review } = await setup({ ...base, [draft]: 'draft' });
  expect((await review('gate1')).reviewHash).toBeDefined();
  expect((await review('gate1+2')).diagnostics).toMatchObject([{ code: 'unexpected_file', path: draft }]);
});

test('rejects invalid project and decision data even with misleading scope and ownership fields', async () => {
  const bad = 'qa/decisions/GATE1-bad.yaml';
  const { review } = await setup({
    ...base,
    'qa/project.yaml': JSON.stringify({ ...project, feature: 'FEAT-other' }),
    [bad]: JSON.stringify({ feature: plan.featureId, scope: 'design' }),
  });
  const result = await review('gate1');
  expect(new Set(result.diagnostics.map(d => d.path))).toEqual(new Set(['qa/project.yaml', bad]));
  expect(result.questions).toStrictEqual([answer]);
  expect(result).not.toHaveProperty('reviewHash');
});

test('blocks a requirement id that is also defined in a different feature', async () => {
  const other = 'qa/features/unrelated.yaml';
  const { review } = await setup({
    ...base, [other]: JSON.stringify({ ...JSON.parse(featureText), featureId: 'FEAT-unrelated' }),
  });
  for (const gate of ['gate1', 'gate1+2'] as const) {
    const result = await review(gate);
    expect(result.diagnostics).toStrictEqual([{
      code: 'duplicate_id', path: other, pointer: '/requirements/0/id', line: 1,
      message: '識別子 REQ-a は qa/features/order.yaml で既に定義されています',
    }]);
    expect(result).not.toHaveProperty('reviewHash');
  }
});

test('checks an external charter against inline declarations in other features', async () => {
  const other = 'qa/features/another.yaml';
  const { cwd, review } = await setup({
    ...base,
    [featurePath]: JSON.stringify({ ...JSON.parse(featureText), ...design }),
    [charterPath]: '---\n' + JSON.stringify(charter) + '\n---\n購入の流れを確認',
  });
  const before = await review('gate1+2');
  expect(before.reviewHash).toBeDefined();
  function definition(id: string) {
    return JSON.stringify({
      ...JSON.parse(featureText), featureId: 'FEAT-other',
      requirements: [{ ...JSON.parse(featureText).requirements[0], id: 'REQ-b' }],
      designModes: [{ mode: 'exploratory-sbtm', id, requirements: ['REQ-b'], risks: ['RISK-REQ-b'] }],
      exploratoryCharters: { [id]: { title: '調査' } },
    });
  }
  const foreign = { ...charter, feature: 'FEAT-third', id: 'SES-other', requirements: ['REQ-c'], risks: ['RISK-REQ-c'] };
  await put(cwd, {
    [other]: definition('SES-other'),
    'qa/features/third.yaml': featureText.replace('FEAT-order', 'FEAT-third').replace('REQ-a', 'REQ-c'),
    'qa/exploratory/third.md': '---\n' + JSON.stringify(foreign) + '\n---\n別機能の検証',
  });
  expect(await review('gate1+2')).toStrictEqual(before);
  await put(cwd, { [other]: definition(charter.id) });
  const result = await review('gate1+2');
  expect(result.diagnostics).toMatchObject([{ code: 'duplicate_id', path: charterPath, message: expect.stringContaining(charter.id) }]);
  expect(result).not.toHaveProperty('reviewHash');
  expect((await review('gate1')).reviewHash).toBeDefined();
});

test.each(['neither', 'selected', 'other'])('detects cross-feature design conflicts only when reviewing designs (retired in %s)', async retired => {
  function definition(id: string, req: string, archived: boolean) {
    return JSON.stringify({
      ...JSON.parse(featureText), featureId: id, requirements: [{ ...JSON.parse(featureText).requirements[0], id: req }],
      ...(archived ? { retired: { defeaters: ['DEF-shared'] } }
        : { defeaters: [{ id: 'DEF-shared', requirements: [req], doubt: '再注文' }] }),
    });
  }
  const other = 'qa/features/another.yaml';
  const { review } = await setup({
    ...base,
    [featurePath]: definition(plan.featureId, 'REQ-a', retired === 'selected'),
    [other]: definition('FEAT-another', 'REQ-b', retired === 'other'),
  });
  expect((await review('gate1')).reviewHash).toBeDefined();
  const result = await review('gate1+2');
  expect(result.diagnostics).toStrictEqual([{
    code: 'duplicate_id', path: featurePath, pointer: retired === 'selected' ? '/retired/defeaters/0' : '/defeaters/0/id', line: 1,
    message: '識別子 DEF-shared は qa/features/another.yaml で既に定義されています',
  }]);
  expect(result).not.toHaveProperty('reviewHash');
});

const otherFeature = 'qa/features/other.yaml';
const foreignPlan = { ...JSON.parse(featureText), featureId: 'FEAT-other', title: '' };
const approved = approval(snapshot, 'gate1', 1);
const approvedPath = 'qa/decisions/GATE1-first.yaml';
test.each([
  ['REQ-a', otherFeature, foreignPlan],
  ['Q-answer', 'qa/questions/Q-other.yaml', { ...question, feature: 'FEAT-other', question: '' }],
  ['INC-waiver', 'qa/incompleteness/INC-other.yaml', { ...waiver, feature: 'FEAT-other', description: '' }],
  ['GATE1-1', 'qa/decisions/GATE1-dup.yaml', { ...approved, feature: 'FEAT-other', decidedBy: '' }],
  ['EXIT-A', 'qa/project.yaml', { ...project, exitCriteria: [...project.exitCriteria, { ...project.exitCriteria[0], id: 'EXIT-A' }] }],
] as const)('detects a duplicate %s before schema validation discards it', async (id, path, raw) => {
  const { cwd, review } = await setup({
    ...base, [approvedPath]: JSON.stringify(approved), [waiverPath]: JSON.stringify(waiver), [path]: JSON.stringify(raw),
  });
  const input = await readReviewInput(await openArtifactReader(cwd), { cwd, env: {}, gate: 'gate1', featureId: plan.featureId });
  expect(input.snapshot?.duplicateIds).toStrictEqual([id]);
  for (const gate of ['gate1', 'gate1+2'] as const) {
    const result = await review(gate);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'duplicate_id', line: 1, message: expect.stringContaining(id),
    }));
    expect(result).not.toHaveProperty('reviewHash');
  }
});

test.each(['plan', 'design'])('checks inbound references in a different feature’s %s question', async scope => {
  const path = 'qa/questions/Q-cross.yaml';
  const other = { ...question, id: 'Q-cross', feature: 'FEAT-other', scope, requirements: ['REQ-a'] };
  const { cwd, review } = await setup({
    ...base, [path]: JSON.stringify(other),
    [otherFeature]: JSON.stringify({ ...foreignPlan, requirements: [{ ...foreignPlan.requirements[0], id: 'REQ-b' }] }),
  });
  for (const gate of ['gate1', 'gate1+2'] as const) {
    const rejected = await review(gate);
    expect(rejected.diagnostics).toMatchObject([{ code: 'foreign_reference', path, pointer: '/requirements/0', line: 1 }]);
    expect(rejected).not.toHaveProperty('reviewHash');
  }
  await put(cwd, { [path]: JSON.stringify({ ...other, requirements: ['REQ-b'] }) });
  expect((await review('gate1')).reviewHash).toBeDefined();
});

test('rejects foreign plan references to both current and retired requirements', async () => {
  const other = {
    ...foreignPlan, requirements: [{ ...foreignPlan.requirements[0], id: 'REQ-b' }],
    lightBrief: { requirements: ['REQ-a'], reason: '理由', deferredScope: '範囲', alternativeVerification: '代替' },
    formalTargets: [{ modelId: 'MODEL-other', functionId: 'cost', requirements: ['REQ-past'] }],
  };
  const { cwd, review } = await setup({
    ...base, [otherFeature]: JSON.stringify(other, null, 2),
    [featurePath]: JSON.stringify({ ...JSON.parse(featureText), retired: { requirements: ['REQ-past'] } }),
  });
  for (const gate of ['gate1', 'gate1+2'] as const) {
    const rejected = await review(gate);
    expect(rejected.diagnostics).toMatchObject([
      { code: 'foreign_reference', path: otherFeature, pointer: '/lightBrief/requirements/0' },
      { code: 'foreign_reference', path: otherFeature, pointer: '/formalTargets/0/requirements/0' },
    ]);
    expect(rejected).not.toHaveProperty('reviewHash');
  }
  await put(cwd, { [otherFeature]: JSON.stringify(other).replace('REQ-a', 'REQ-b').replace('REQ-past', 'REQ-b') });
  expect((await review('gate1')).reviewHash).toBeDefined();
});

test('checks inbound policy and baseline references from plans and decisions in both scoped commands', async () => {
  const joint = approval(snapshot, 'gate1+2', 2);
  const design = { ...decision('gate2', 3), outcome: 'rejected' };
  const otherPath = 'qa/decisions/GATE12-other.yaml';
  const other = JSON.parse(featureText.replace('FEAT-order', 'FEAT-other').replace('REQ-a', 'REQ-b'));
  const foreign = { ...joint, feature: 'FEAT-other', id: 'GATE12-other' };
  const { cwd, review } = await setup({
    ...base, [approvedPath]: JSON.stringify(approved),
    'qa/decisions/GATE12-2.yaml': JSON.stringify(joint), 'qa/decisions/GATE2-3.yaml': JSON.stringify(design),
    [otherFeature]: JSON.stringify({ ...other, policyReview: { ...downgrade, previousDecisionId: foreign.id } }),
    [otherPath]: JSON.stringify(foreign),
  });
  const reader = await openArtifactReader(cwd);
  await expect(checkWorkspace(reader)).resolves.toMatchObject({ diagnostics: [] });
  await expect(review('gate1')).resolves.toHaveProperty('reviewHash');

  await put(cwd, {
    [otherFeature]: JSON.stringify({
      ...other, policyReview: { ...downgrade, previousDecisionId: approved.id, additionalDecisionIds: [joint.id] },
    }),
    [otherPath]: JSON.stringify({
      ...foreign, policyReview: { ...downgrade, previousDecisionId: joint.id, additionalDecisionIds: [approved.id] },
      baseline: { ...joint.baseline, previousPaths: ['src/**'], reconfirmedDecisionIds: [design.id, joint.id] },
    }),
  });
  const expected = [
    [otherFeature, '/policyReview/previousDecisionId', approved.id],
    [otherFeature, '/policyReview/additionalDecisionIds/0', joint.id],
    [otherPath, '/policyReview/previousDecisionId', joint.id],
    [otherPath, '/policyReview/additionalDecisionIds/0', approved.id],
    [otherPath, '/baseline/reconfirmedDecisionIds/0', design.id],
    [otherPath, '/baseline/reconfirmedDecisionIds/1', joint.id],
  ].map(([path, pointer, id]) => ({
    code: 'foreign_reference', path, pointer, line: 1, message: `参照先 ${id} は別の機能（FEAT-order）に属しています`,
  }));
  const check = await checkWorkspace(reader, { scope: plan.featureId });
  expect.soft(check.diagnostics).toHaveLength(expected.length);
  expect.soft(check.diagnostics).toEqual(expect.arrayContaining(expected));
  for (const gate of ['gate1', 'gate2', 'gate1+2'] as const) {
    const blocked = await review(gate);
    expect.soft(blocked.diagnostics).toHaveLength(expected.length);
    expect.soft(blocked.diagnostics).toEqual(expect.arrayContaining(expected));
    expect.soft(blocked).not.toHaveProperty('reviewHash');
  }
});

test('keeps malformed policy references scoped without accepting a different gate or shape', async () => {
  const other = JSON.parse(featureText.replace('FEAT-order', 'FEAT-other').replace('REQ-a', 'REQ-b'));
  const { cwd, review } = await setup({
    ...base, [approvedPath]: JSON.stringify(approved),
    [otherFeature]: JSON.stringify({
      ...other, policyReview: { ...downgrade, previousDecisionId: [approved.id], additionalDecisionIds: approved.id },
    }),
  });
  const reader = await openArtifactReader(cwd);
  const scoped = async () => (await checkWorkspace(reader, { scope: plan.featureId })).diagnostics;
  const invalid = [
    { code: 'invalid_value', path: otherFeature, pointer: '/policyReview/additionalDecisionIds' },
    { code: 'invalid_value', path: otherFeature, pointer: '/policyReview/previousDecisionId' },
  ];
  expect.soft(await scoped()).toMatchObject(invalid);
  expect.soft((await review('gate1')).diagnostics).toEqual(expect.arrayContaining(invalid.map(d => expect.objectContaining(d))));

  const wrong = { ...downgrade, previousDecisionId: 'GATE2-x', additionalDecisionIds: ['GATE12-missing'] };
  await put(cwd, { [otherFeature]: JSON.stringify({ ...other, policyReview: wrong }) });
  expect(await scoped()).toStrictEqual([]);
  expect((await review('gate1')).reviewHash).toBeDefined();
  const check = await checkWorkspace(reader, { scope: 'FEAT-other' });
  expect(check.diagnostics).toMatchObject([
    { code: 'undefined_reference', pointer: '/policyReview/additionalDecisionIds/0' },
    { code: 'traceability_bypass', pointer: '/policyReview/previousDecisionId' },
  ]);

  await put(cwd, {
    [otherFeature]: JSON.stringify({ ...other, policyReview: downgrade }),
    'qa/decisions/GATE12-1.yaml': JSON.stringify({ ...decision('gate2', 1), id: 'GATE12-1', outcome: 'rejected' }),
  });
  expect((await review('gate1')).diagnostics).toContainEqual(expect.objectContaining({
    code: 'traceability_bypass', path: otherFeature, pointer: '/policyReview/previousDecisionId',
  }));
});

test('reports missing owners of questions, waivers and decisions consistently with scoped checks', async () => {
  const feature = 'FEAT-ordr';
  const path = 'qa/questions/Q-typo.yaml';
  const { cwd, review } = await setup({
    ...base,
    [path]: JSON.stringify({
      schemaVersion: 1, id: 'Q-typo', feature, scope: 'plan', source: 'undefined_spec',
      status: 'open', question: '取消可能か',
    }),
    [waiverPath]: JSON.stringify({ ...waiver, feature, scope: 'design' }),
    [approvedPath]: JSON.stringify({ ...approved, feature }),
  });
  const checked = await checkWorkspace(await openArtifactReader(cwd), { scope: plan.featureId });
  const owners = checked.diagnostics.filter(d => d.pointer === '/feature');
  expect(owners.map(d => d.path).sort()).toStrictEqual([path, waiverPath, approvedPath].sort());
  for (const gate of ['gate1', 'gate1+2'] as const) {
    const result = await review(gate);
    expect(result.diagnostics).toHaveLength(3);
    expect(result.diagnostics).toEqual(expect.arrayContaining(owners));
    expect(result.questions).toStrictEqual([answer]);
    expect(result).not.toHaveProperty('reviewHash');
  }
});

test('a feature with no ID cannot own a question with no feature', async () => {
  const { cwd } = await setup({
    ...base,
    [otherFeature]: JSON.stringify({ schemaVersion: 1 }),
    [questionPath]: JSON.stringify({ ...question, feature: undefined }),
  });
  const { files } = await scanSources(await openArtifactReader(cwd), 'review');
  expect(reviewReferences(files.map(extractFile), plan.featureId).diagnostics).toContainEqual(
    expect.objectContaining({ path: questionPath, pointer: '/feature' }),
  );
});

test('distinguishes an unfinished owner from a missing one even before schema validation', async () => {
  const path = 'qa/questions/Q-other.yaml';
  const value = { ...question, id: 'Q-other', feature: 'FEAT-other' };
  const { cwd, review } = await setup({
    ...base, [path]: JSON.stringify(value),
    [otherFeature]: JSON.stringify({ schemaVersion: 1, featureId: value.feature, title: '' }),
  });
  expect((await review('gate1')).reviewHash).toBeDefined();
  await put(cwd, { [path]: JSON.stringify({ ...value, feature: 'FEAT-ordr', schemaVersion: 2 }) });
  const result = await review('gate1');
  expect(result.diagnostics).toMatchObject([{ path, code: 'unsupported_schema_version', pointer: '/schemaVersion' }]);
  expect(result).not.toHaveProperty('reviewHash');
});

test.each([
  ['qa/questions/Q-unfinished.yaml', { ...question, scope: 'design', answer: '' }],
  ['qa/incompleteness/INC-unfinished.yaml', { ...waiver, scope: 'design', status: 'draft' }],
] as const)('rejects a draft sharing a plan ID at %s', async (path, raw) => {
  const { review } = await setup({ ...base, [waiverPath]: JSON.stringify(waiver), [path]: JSON.stringify(raw) });
  const result = await review('gate1');
  expect(result.diagnostics).toMatchObject([{ code: 'duplicate_id', pointer: '/id' }]);
  expect(result.issues).toContainEqual({ code: 'duplicate_id', id: raw.id });
  expect(result.questions).toStrictEqual([answer]);
  expect(result).not.toHaveProperty('reviewHash');
});

test('separates invalid design bodies from identifiable design definitions', async () => {
  const defeaters = [{ id: 'DEF-both', doubt: '例外', requirements: ['REQ-a'] }];
  const { review } = await setup({
    ...base, [featurePath]: JSON.stringify({ ...JSON.parse(featureText), defeaters }),
    [otherFeature]: JSON.stringify({
      ...foreignPlan, designModes: 'broken', requirements: [{ ...foreignPlan.requirements[0], id: 'REQ-b' }],
      defeaters: [{ ...defeaters[0], requirements: ['REQ-b'] }],
    }),
  });
  expect((await review('gate1')).reviewHash).toBeDefined();
  const failed = await review('gate1+2');
  expect(failed.diagnostics).toMatchObject([{ code: 'duplicate_id', pointer: '/defeaters/0/id' }]);
  expect(failed).not.toHaveProperty('reviewHash');
});

test.each(['gate2', 'gate1+2'] as const)('keeps a readable plan and due waiver with an invalid design in %s', async gate => {
  const { review } = await setup({
    ...base, [waiverPath]: JSON.stringify(waiver),
    [featurePath]: JSON.stringify({ ...JSON.parse(featureText), designModes: 'unfinished' }),
  });
  const rejected = await review(gate, Date.parse(waiver.revisitAt));
  expect(rejected.plan).toStrictEqual(plan);
  expect(rejected.incompleteness).toStrictEqual([{ path: waiverPath, ...waiver }]);
  expect(rejected.issues).toContainEqual({ code: 'revisit_at_due', id: waiver.id });
  expect(rejected.diagnostics).toMatchObject([{ path: featurePath, pointer: '/designModes' }]);
  expect(rejected).not.toHaveProperty('reviewHash');
});

test('preserves a reviewed policy when an explicitly referenced design answer becomes unfinished', async () => {
  const prior = approval(watched(['src/**'], 'required'), 'gate1', 0);
  const next = watched(['src/**'], 'diagnostic', { ...downgrade, previousDecisionId: prior.id });
  const value = { ...question, id: 'Q-design', scope: 'design' as const };
  const path = 'qa/questions/Q-design.yaml';
  const current = { ...next, decisions: [prior], questions: [{ ...file(path, JSON.stringify(value)), value }] };
  const joint = { ...approval(current, 'gate1+2', 1), questions: [value.id] };
  const { cwd, review } = await setup({
    'qa/project.yaml': JSON.stringify(project), [featurePath]: watched(['src/**'], 'diagnostic').feature.bytes,
    [path]: JSON.stringify(value), [approvedPath]: JSON.stringify(prior), 'qa/decisions/GATE12-1.yaml': JSON.stringify(joint),
  });
  expect((await review('gate1')).reviewHash).toBeDefined();
  await put(cwd, { [path]: JSON.stringify({ ...value, answer: '' }) });
  const planOnly = await review('gate1');
  expect(planOnly.issues).toStrictEqual([]);
  expect(planOnly.reviewHash).toBeDefined();
  expect((await review('gate1+2')).diagnostics).toMatchObject([{ path, pointer: '/answer' }]);
  for (const duplicate of ['qa/questions/Q-a.yaml', 'qa/questions/Q-z.yaml']) {
    await put(cwd, { [duplicate]: JSON.stringify({ ...value, id: 'Q-DESIGN', answer: '' }) });
    const ambiguous = await review('gate1');
    expect(ambiguous.diagnostics).toMatchObject([{ code: 'duplicate_id', pointer: '/id' }]);
    expect(ambiguous.issues).toContainEqual({ code: 'policy_review_required', id: prior.id });
    expect(ambiguous).not.toHaveProperty('reviewHash');
    await rm(cwd + '/' + duplicate);
  }
  await rm(cwd + '/' + path);
  expect((await review('gate1')).issues).toContainEqual({ code: 'policy_review_required', id: prior.id });
});

test('refuses to select a plan by filename when two files claim the same feature', async () => {
  const { review } = await setup({ ...base, [otherFeature]: featureText.replace('注文', '別の注文') });
  const result = await review('gate1');
  expect(result.plan).toBeUndefined();
  expect(result.questions).toStrictEqual([answer]);
  expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'duplicate_id', pointer: '/featureId' }));
  expect(result).not.toHaveProperty('reviewHash');
});

test.each([
  [approvedPath, JSON.stringify(approved)], [waiverPath, JSON.stringify(waiver)],
  [charterPath, '---\n' + JSON.stringify(charter) + '\n---\n探索'],
])('reports an orphaned owner at %s', async (path, content) => {
  const { review } = await setup({ 'qa/project.yaml': JSON.stringify(project), [path]: content });
  const result = await review('gate1+2');
  expect(result.diagnostics).toMatchObject([{ code: 'undefined_reference', path, pointer: '/feature', line: path === charterPath ? 2 : 1 }]);
  expect(result).not.toHaveProperty('reviewHash');
});

test('locates a missing field at its parent line', async () => {
  const { review } = await setup({ ...base, [questionPath]: JSON.stringify({ ...question, answer: undefined }) });
  expect((await review('gate1')).diagnostics).toContainEqual(expect.objectContaining({ path: questionPath, line: 1 }));
});

test.each(['qa/project.yaml', 'qa/decisions', 'qa/decisions/GATE1-old.yaml'])(
  'reports an I/O failure with a relative source path for %s', async path => {
    const { cwd } = await setup({ ...base, 'qa/decisions/GATE1-old.yaml': 'invalid' });
    const reader = await openArtifactReader(cwd);
    const fail = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
    const failing = {
      ...reader,
      read: (file: Parameters<typeof reader.read>[0]) => file === path ? fail() : reader.read(file),
      list: (dir: Parameters<typeof reader.list>[0]) => dir === path ? fail() : reader.list(dir),
    };
    await expect(readReviewInput(failing, { cwd, env: {}, gate: 'gate1', featureId: plan.featureId }))
      .rejects.toMatchObject({ code: 'READ_FAILED', details: { path }, cause: { code: 'EACCES' } });
  },
);

test.each(['plan', 'design'])('retains malformed inbound %s references without reporting unrelated schema errors', async scope => {
  const path = 'qa/questions/Q-foreign.yaml';
  const foreign = { ...question, id: 'Q-foreign', feature: 'FEAT-other', scope, requirements: 'REQ-a', answer: '' };
  const { review } = await setup({
    ...base, [path]: JSON.stringify(foreign),
    [otherFeature]: featureText.replace('FEAT-order', 'FEAT-other').replace('REQ-a', 'REQ-b'),
  });
  const result = await review('gate1');
  expect(result.diagnostics).toMatchObject([{ path, pointer: '/requirements', line: 1 }]);
  expect(result).not.toHaveProperty('reviewHash');
});

test('reserves retired IDs even in an unfinished foreign plan', async () => {
  const raw = { ...foreignPlan, requirements: [], retired: { requirements: ['REQ-a'] } };
  const { review } = await setup({ ...base, [otherFeature]: JSON.stringify(raw) });
  expect((await review('gate1')).diagnostics).toMatchObject([{ code: 'duplicate_id', pointer: '/retired/requirements/0' }]);
});

test('reserves model IDs in unfinished plans without requiring a design', async () => {
  const current = watched(['src/**'], 'diagnostic');
  const formalTargets = current.feature.plan.formalTargets?.map(target => ({ ...target, requirements: ['REQ-b'] }));
  const other = { ...foreignPlan, requirements: [], formalTargets };
  const { review } = await setup({ ...base, [featurePath]: current.feature.bytes, [otherFeature]: JSON.stringify(other) });
  expect((await review('gate1')).diagnostics).toMatchObject([{ code: 'duplicate_id', pointer: '/formalTargets/0/modelId' }]);
});

test('keeps the identity of a referenced defeater while a design is being edited', async () => {
  const prior = approval(watched(['src/**'], 'required'), 'gate1', 0);
  const defs = { defeaters: [{ id: 'DEF-shared', requirements: ['REQ-a'], doubt: '再注文' }] };
  const current = withFeature(watched(['src/**'], 'diagnostic', { ...downgrade, previousDecisionId: prior.id }), defs);
  const joint = { ...approval({ ...current, decisions: [prior] }, 'gate1+2', 1), defeaters: ['DEF-shared'] };
  const design = withFeature(watched(['src/**'], 'diagnostic'), defs);
  const { cwd, review } = await setup({
    'qa/project.yaml': JSON.stringify(project), [featurePath]: design.feature.bytes,
    [approvedPath]: JSON.stringify(prior), 'qa/decisions/GATE12-1.yaml': JSON.stringify(joint),
  });
  expect((await review('gate1')).reviewHash).toBeDefined();
  const edited = { ...JSON.parse(Buffer.from(design.feature.bytes).toString()), designModes: 'draft' };
  await put(cwd, { [featurePath]: JSON.stringify(edited) });
  const input = await readReviewInput(await openArtifactReader(cwd), { cwd, env: {}, gate: 'gate1', featureId: plan.featureId });
  expect(input.snapshot?.draftReferences).toStrictEqual([{ id: 'DEF-shared', feature: plan.featureId }]);
  expect((await review('gate1')).reviewHash).toBeDefined();
  expect((await review('gate1+2')).diagnostics).toMatchObject([{ path: featurePath, pointer: '/designModes' }]);
  await put(cwd, { [featurePath]: JSON.stringify({ ...edited, defeaters: [] }) });
  expect((await review('gate1')).issues).toContainEqual({ code: 'policy_review_required', id: prior.id });
});

test('keeps the selected plan visible on non-feature duplicates and an unidentified draft', async () => {
  const { review } = await setup({
    ...base, 'qa/features/draft.yaml': 'schemaVersion: 1\n',
    'qa/questions/Q-other.yaml': JSON.stringify({ ...question, feature: 'FEAT-other' }),
  });
  const result = await review('gate1');
  expect(result.plan).toStrictEqual(plan);
  expect(result.diagnostics).toContainEqual(expect.objectContaining({ pointer: '/featureId', path: 'qa/features/draft.yaml' }));
  expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'duplicate_id', pointer: '/id' }));
  expect(result).not.toHaveProperty('reviewHash');
});

test('keeps an existing project conflict as a review diagnostic', async () => {
  const { review } = await setup({ 'qa/project.yaml/child': 'conflict', [featurePath]: featureText });
  const result = await review('gate1');
  expect(result.diagnostics).toMatchObject([{ path: 'qa/project.yaml', code: 'unexpected_file' }]);
  expect(result).not.toHaveProperty('reviewHash');
});

test.each([
  ['sessions', 'SES-past'], ['models', 'MODEL-past'],
])('keeps retired %s reserved across features in the absence of a current design', async (category, id) => {
  const retired = { [category]: [id] };
  const raw = { ...foreignPlan, requirements: [], retired };
  const { review } = await setup({
    ...base, [featurePath]: JSON.stringify({ ...JSON.parse(featureText), retired }),
    [otherFeature]: JSON.stringify(raw),
  });
  expect((await review('gate1')).diagnostics).toMatchObject([{ code: 'duplicate_id', pointer: '/retired/' + category + '/0' }]);
});

test('does not merge a planned formal model with a structured design of the same name', async () => {
  const current = watched(['src/**'], 'diagnostic');
  const raw = JSON.parse(Buffer.from(current.feature.bytes).toString());
  const modes = [{ ...raw.designModes[0], mode: 'structured-model' }];
  const { review } = await setup({ ...base, [featurePath]: JSON.stringify({ ...raw, designModes: modes }) });
  const full = await review('gate1+2');
  expect(full.diagnostics).toContainEqual(expect.objectContaining({ code: 'duplicate_id', pointer: '/formalTargets/0/modelId' }));
  expect(full).not.toHaveProperty('reviewHash');
});

test('leaves the assessment of the selected design to the gate checks', async () => {
  const raw = JSON.parse(featureText);
  const mode = { mode: 'structured-model', id: 'MODEL-sample', requirements: ['REQ-a'], risks: ['RISK-REQ-b'] };
  const { review } = await setup({
    ...base, [featurePath]: JSON.stringify({
      ...raw, requirements: [...raw.requirements, { ...raw.requirements[0], id: 'REQ-b' }], designModes: [mode],
      structuredModel: {},
    }),
  });
  const result = await review('gate1+2');
  expect(result.diagnostics).toStrictEqual([]);
  expect(result.issues).toContainEqual(expect.objectContaining({ code: 'traceability_bypass' }));
  expect(result).not.toHaveProperty('reviewHash');
});

test('keeps reserved IDs in review without changing the definitions in check', async () => {
  const { cwd, review } = await setup({
    ...base, [otherFeature]: JSON.stringify({
      ...JSON.parse(featureText.replace('REQ-a', 'REQ-b')), featureId: 'FEAT-other', retired: { requirements: ['REQ-a'] },
    }),
  });
  const inspected = await checkWorkspace(await openArtifactReader(cwd));
  expect(inspected.diagnostics.filter(item => item.code === 'duplicate_id')).toStrictEqual([]);
  expect((await review('gate1')).diagnostics).toMatchObject([{ code: 'duplicate_id', pointer: '/retired/requirements/0' }]);
});

test('retains only the selected feature’s draft reference identities', async () => {
  const { cwd } = await setup({
    ...base,
    [otherFeature]: JSON.stringify({
      ...JSON.parse(featureText.replace('REQ-a', 'REQ-b')), featureId: 'FEAT-other', designModes: 'draft',
      defeaters: [{ id: 'DEF-foreign', requirements: ['REQ-b'], doubt: '取消' }],
    }),
    'qa/questions/Q-foreign.yaml': JSON.stringify({ ...question, scope: 'design', id: 'Q-foreign', feature: 'FEAT-other', answer: '' }),
    [waiverPath]: JSON.stringify({ ...waiver, scope: 'design', status: 'draft' }),
  });
  const input = await readReviewInput(await openArtifactReader(cwd), { cwd, env: {}, gate: 'gate1', featureId: plan.featureId });
  expect(input.snapshot?.draftReferences).toStrictEqual([{ feature: plan.featureId, id: waiver.id }]);
  const result = calculateReview(input, now);
  expect(result.incompleteness).toStrictEqual([]);
  expect(result.reviewHash).toBeDefined();
});

test('keeps retired defeaters separate from active draft identities', async () => {
  const raw = { ...JSON.parse(featureText), designModes: 'draft', retired: { defeaters: ['DEF-past'] } };
  const { cwd } = await setup({ ...base, [featurePath]: JSON.stringify(raw) });
  const input = await readReviewInput(await openArtifactReader(cwd), { cwd, env: {}, gate: 'gate1', featureId: plan.featureId });
  expect(input.snapshot?.draftReferences).toStrictEqual([]);
  expect(input.snapshot?.feature.plan.retired?.defeaters).toStrictEqual(['DEF-past']);
});

test('invalidates duplicate decisions from another feature even when the duplicate fails schema validation', async () => {
  const other = featureText.replace('FEAT-order', 'FEAT-other').replace('REQ-a', 'REQ-b');
  const foreignPath = 'qa/decisions/GATE1-other.yaml';
  const seed = await setup({ ...base, [otherFeature]: other, 'src/order.ts': 'register()' });
  const readSeed = async (gate: ReviewRequest['gate']) =>
    readReviewInput(await openArtifactReader(seed.cwd), { cwd: seed.cwd, env: {}, gate, featureId: plan.featureId });
  const gate1 = { ...approval((await readSeed('gate1')).snapshot!, 'gate1', 1), id: 'GATE1-first' };
  await put(seed.cwd, { 'qa/decisions/GATE1-1.yaml': JSON.stringify(gate1) });
  const gate2 = approval((await readSeed('gate2')).snapshot!, 'gate2', 2);
  const baseDecisions = {
    ...base,
    [otherFeature]: other,
    'src/order.ts': 'register()',
    'qa/decisions/GATE1-1.yaml': JSON.stringify(gate1),
    'qa/decisions/GATE2-2.yaml': JSON.stringify(gate2),
  };

  // 1. 無関係な別機能の不正決裁は対象の判定に影響しない。
  const unrelated = await setup({
    ...baseDecisions,
    [foreignPath]: JSON.stringify({ ...decision('gate1', 9), feature: 'FEAT-other', outcome: 'rejected', decidedBy: '' }),
  });
  const ok = await unrelated.review('gate2');
  expect(ok.diagnostics).toStrictEqual([]);
  expect(ok.previous).toMatchObject({ gate1: { validity: 'valid', issues: [] }, gate2: { validity: 'valid', issues: [] } });
  expect(ok.comparison?.inputs).toBe('match');
  expect(ok.prerequisiteDecisionId).toBe(gate1.id);
  expect(ok.reviewHash).toBeDefined();

  // 2. 別機能のスキーマ不正な重複決裁（大小文字違い含む）は正常な重複と同様に valid / match / 前提 ID を残さない。
  const results = [];
  for (const variant of [
    { ...decision('gate1', 1), id: gate1.id, feature: 'FEAT-other', outcome: 'rejected', decidedBy: '' },
    { ...decision('gate1', 1), id: 'GATE1-FIRST', feature: 'FEAT-other', outcome: 'rejected', decidedBy: '' },
    { ...decision('gate1', 1), id: gate1.id, feature: 'FEAT-other', outcome: 'rejected', decidedBy: '責任者' },
  ]) {
    const dup = await setup({ ...baseDecisions, [foreignPath]: JSON.stringify(variant) });
    const result = await dup.review('gate2');
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'duplicate_id' }));
    expect(result.previous?.gate1).toMatchObject({
      validity: 'stale', issues: [{ code: 'duplicate_id', id: gate1.id }, { code: 'policy_review_required', id: gate1.id }],
    });
    expect(result.previous?.gate2).toMatchObject({
      validity: 'stale',
      issues: [
        { code: 'duplicate_id', id: gate1.id },
        { code: 'prerequisite_changed' },
      ],
    });
    expect(result.comparison?.inputs).toBe('unavailable');
    expect(result.prerequisiteDecisionId).toBeUndefined();
    expect(result.issues).toEqual(expect.arrayContaining([
      { code: 'duplicate_id', id: gate1.id }, { code: 'gate1_required' },
    ]));
    expect(result).not.toHaveProperty('reviewHash');
    results.push({
      previous: result.previous, comparison: result.comparison,
      prerequisiteDecisionId: result.prerequisiteDecisionId, issues: result.issues,
    });
  }
  expect(results[0]).toStrictEqual(results[2]);
  expect(results[1]).toStrictEqual(results[2]);

  // 3. 別機能の不正決裁でも対象への不正参照があれば診断が出て発行が止まる。
  const badRef = await setup({
    ...baseDecisions,
    [foreignPath]: JSON.stringify({
      ...decision('gate1', 9), feature: 'FEAT-other', decidedBy: '',
      policyReview: { ...downgrade, previousDecisionId: gate1.id },
    }),
  });
  const blocked = await badRef.review('gate2');
  expect(blocked.diagnostics).toContainEqual(expect.objectContaining({
    code: 'foreign_reference', path: foreignPath, pointer: '/policyReview/previousDecisionId',
  }));
  expect(blocked).not.toHaveProperty('reviewHash');
});
