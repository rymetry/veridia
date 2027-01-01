import { rm } from 'node:fs/promises';
import { expect, onTestFinished, test } from 'vitest';
import { answerHash, calculateReview, openArtifactReader, readReviewInput, type ReviewRequest } from '../src/index.ts';
import { featureText, now, plan, project, question, waiver } from './gate-fixtures.ts';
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
    'qa/questions/Q-draft.yaml': JSON.stringify({ ...question, scope: 'design', answer: '' }),
    [waiverPath]: JSON.stringify({ ...waiver, scope: 'design', status: 'draft' }),
    'qa/features/other.yaml': JSON.stringify({ featureId: 'FEAT-other', title: 0 }),
    'qa/features/second.yaml': featureText.replace('FEAT-order', 'FEAT-second').replace('REQ-a', 'REQ-second'),
    'qa/questions/Q-other.yaml': JSON.stringify({ feature: 'FEAT-other', question: 3 }),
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
    code: 'duplicate_id', path: copy, pointer: '/featureId', line: 3, message: '機能 ID FEAT-Order が重複しています',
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
  expect(input.snapshot?.watch).toStrictEqual({ environment: { kind: 'unknown' }, files: [] });
  expect(calculateReview(input, now).questions).toStrictEqual([answer]);
  await put(cwd, { [questionPath]: JSON.stringify({ ...question, answer: '' }) });
  const failed = calculateReview(await readReviewInput(reader, request), now);
  expect(failed.diagnostics).toMatchObject([{ path: questionPath, pointer: '/answer', line: 1 }]);
  expect(failed).not.toHaveProperty('reviewHash');
});

test('keeps the version of an answer after the target feature disappears', async () => {
  const { review } = await setup({ 'qa/project.yaml': JSON.stringify(project), [questionPath]: JSON.stringify(question) });
  const result = await review('gate1');
  expect(result.diagnostics).toStrictEqual([{
    code: 'undefined_reference', path: questionPath, pointer: '/feature', line: null,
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
      code: 'duplicate_id', path: other, pointer: '', line: null,
      message: '識別子 REQ-a は qa/features/order.yaml と重複しています',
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
  const foreign = { ...charter, feature: 'FEAT-third', id: 'SES-other' };
  await put(cwd, {
    [other]: definition('SES-other'),
    'qa/exploratory/third.md': '---\n' + JSON.stringify(foreign) + '\n---\n別機能の検証',
  });
  expect(await review('gate1+2')).toStrictEqual(before);
  await put(cwd, { [other]: definition(charter.id) });
  const result = await review('gate1+2');
  expect(result.diagnostics).toMatchObject([{ code: 'duplicate_id', path: other, message: expect.stringContaining(charter.id) }]);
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
    code: 'duplicate_id', path: other, pointer: '', line: null,
    message: '識別子 DEF-shared は qa/features/order.yaml と重複しています',
  }]);
  expect(result).not.toHaveProperty('reviewHash');
});
