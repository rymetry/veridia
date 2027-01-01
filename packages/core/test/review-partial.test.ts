import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { answerHash, calculateReview, checkWorkspace, openArtifactReader, readReviewInput, type ReviewRequest } from '../src/index.ts';
import { approval, watched, withFeature } from './gate-approval-fixtures.ts';
import { audit, featureText, file, hash, now, plan, project, question, snapshot, waiver } from './gate-fixtures.ts';
import { put, workspaceWith, type Files } from './workspace.ts';

const featurePath = snapshot.feature.path;
const questionPath = 'qa/questions/Q-answer.yaml';
const waiverPath = 'qa/incompleteness/INC-waiver.yaml';
const jointPath = 'qa/decisions/GATE12-1.yaml';

async function workspace(files: Files) {
  const cwd = await workspaceWith({ 'qa/project.yaml': JSON.stringify(project), [featurePath]: featureText, ...files });
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const reader = await openArtifactReader(cwd);
  async function review(gate: ReviewRequest['gate'], at = now) {
    const input = await readReviewInput(reader, { cwd, env: {}, gate, featureId: plan.featureId });
    return calculateReview(input, at);
  }
  return { cwd, review };
}

function source<T>(path: string, value: T) {
  return { ...file(path, JSON.stringify(value)), value };
}

test.each(['structuredModel', 'formalModel'])('checks %s numbers only when reviewing the design', async model => {
  const raw = model === 'formalModel'
    ? JSON.parse(Buffer.from(watched(['src/**'], 'required').feature.bytes).toString())
    : { ...JSON.parse(featureText), designModes: [
      { mode: 'structured-model', id: 'MODEL-a', requirements: ['REQ-a'], risks: ['RISK-REQ-a'] },
    ] };
  delete raw[model];
  const prefix = JSON.stringify(raw).slice(0, -1) + ',\n"' + model + '": {"limits": [\n';
  const values = ['0.5', '9007199254740992', '.inf', '.nan', '1.0000000000000000001'];
  const { cwd, review } = await workspace({
    [featurePath]: prefix + values.join(',\n') + ']}}',
    [questionPath]: JSON.stringify(question),
  });
  const expected = values.map((_, i) => ({
    code: 'invalid_value', path: featurePath, pointer: '/' + model + '/limits/' + i, line: i + 3,
    message: 'モデルの数値は安全整数にのみ対応しています',
  }));
  const check = await checkWorkspace(await openArtifactReader(cwd), { scope: plan.featureId });
  expect(check.diagnostics.filter(d => d.pointer.startsWith('/' + model))).toStrictEqual(expected);
  const result = await review('gate1+2');
  expect(result.diagnostics).toStrictEqual(expected);
  expect(result.questions).toStrictEqual([{ ...question, path: questionPath, answerHash: answerHash(question) }]);
  expect(result).not.toHaveProperty('design');
  expect(result).not.toHaveProperty('reviewHash');
  const planning = await review('gate1');
  expect(planning.diagnostics).toStrictEqual([]);
  expect(planning.reviewHash).toBeDefined();
  await put(cwd, { [featurePath]: prefix + 'null, "0.5", 1.0, 9007199254740991]}}' });
  expect((await review('gate1+2')).design).toMatchObject({ [model]: { limits: [null, '0.5', 1, 9007199254740991] } });
});

test.each(['gate2', 'gate1+2'] as const)('does not infer an empty design or proof exemption for an invalid %s design', async gate => {
  const formal = watched(['src/**'], 'required').feature;
  const raw = JSON.parse(Buffer.from(formal.bytes).toString());
  const { cwd, review } = await workspace({
    [featurePath]: JSON.stringify({ ...raw, defeaters: 'draft' }),
    [questionPath]: JSON.stringify(question),
    [waiverPath]: JSON.stringify({ ...waiver, scope: 'design' }),
  });
  const request = await readReviewInput(await openArtifactReader(cwd), { cwd, env: {}, gate, featureId: plan.featureId });
  expect(request.snapshot).toBeUndefined();
  expect(request).toMatchObject({ partial: { plan: formal.plan } });
  const result = calculateReview(request, Date.parse(waiver.revisitAt));
  expect(result.diagnostics).toMatchObject([{ pointer: '/defeaters', path: featurePath }]);
  expect(result.plan).toStrictEqual(formal.plan);
  expect(result.questions).toStrictEqual([{ ...question, path: questionPath, answerHash: answerHash(question) }]);
  expect(result.incompleteness).toStrictEqual([{ ...waiver, path: waiverPath, scope: 'design' }]);
  expect(result.issues).toStrictEqual([{ code: 'revisit_at_due', id: waiver.id }]);
  for (const field of ['design', 'proof', 'proofRequired', 'evidence', 'reviewHash']) {
    expect(result).not.toHaveProperty(field);
  }
  await put(cwd, { [featurePath]: formal.bytes });
  const complete = await review(gate);
  expect(complete.proofRequired).toBe(true);
  expect(complete.proof).toStrictEqual({ status: 'disconnected' });
  expect(complete.design).toStrictEqual(formal.design);
});

test('a draft mode cannot turn a recorded resolution into a missing defeater', async () => {
  const raw = JSON.parse(featureText);
  const { review } = await workspace({
    [featurePath]: JSON.stringify({
      ...raw, tailoring: 'standard-e2e', designModes: 'draft',
      requirements: [{ ...raw.requirements[0], risk: { impact: 5, probability: 5 } }],
      defeaters: [{
        id: 'DEF-1', requirements: ['REQ-a'], doubt: '二重注文',
        resolution: 'resolved_by_spec_update', rationale: '再送時に注文番号を照合',
      }],
    }),
  });
  const result = await review('gate2');
  expect(result.diagnostics).toMatchObject([{ pointer: '/designModes' }]);
  expect(result.plan?.requirements[0]?.source).toStrictEqual(plan.requirements[0]!.source);
  expect(result.issues).toStrictEqual([]);
  expect(result).not.toHaveProperty('reviewHash');
});

test.each([
  [questionPath, question.id], [waiverPath, waiver.id],
])('confirms removal of %s from a combined approval during a plan review', async (path, id) => {
  const joint = approval({
    ...snapshot, questions: [source(questionPath, question)], incompleteness: [source(waiverPath, waiver)],
  }, 'gate1+2', 1);
  const record = { ...joint, questions: [question.id], incompleteness: [waiver.id], audit: audit(joint.inputHashes) };
  const { cwd, review } = await workspace({
    [questionPath]: JSON.stringify(question), [waiverPath]: JSON.stringify(waiver), [jointPath]: JSON.stringify(record),
  });
  expect((await review('gate1')).previous?.gate1).toMatchObject({ validity: 'unverified', issues: [] });
  await rm(join(cwd, path));
  const expected = {
    validity: 'stale',
    issues: [{ code: 'audit_inputs_changed' }, { code: 'inputs_changed' }, { code: 'undefined_reference', id }],
  };
  expect((await review('gate1+2')).previous?.gate1).toMatchObject(expected);
  expect((await review('gate1')).previous?.gate1).toMatchObject(expected);
});

test('retains a combined approval’s audit defects and missing references independently of current findings', async () => {
  const joint = approval(snapshot, 'gate1+2', 1);
  const findings = { ...audit(joint.inputHashes), unresolvedFindings: { P0: 1, P1: 0, minor: 0 } };
  const { cwd, review } = await workspace({ [jointPath]: JSON.stringify({ ...joint, audit: findings }) });
  const result = await review('gate1');
  expect(result.issues).toStrictEqual([]);
  expect(result.previous?.gate1).toMatchObject({ validity: 'stale', issues: [{ code: 'audit_findings' }] });
  await put(cwd, { [jointPath]: JSON.stringify({
    ...joint, questions: ['Q-missing'], audit: audit({ ...joint.inputHashes, [featurePath]: hash('過去の設計') }),
  }) });
  expect((await review('gate1')).previous?.gate1).toMatchObject({
    validity: 'stale', issues: [{ code: 'audit_inputs_changed' }, { code: 'undefined_reference', id: 'Q-missing' }],
  });
});

test('excludes unread charters and present design drafts from confirmed deletions', async () => {
  const design = { ...question, scope: 'design' as const };
  const charter = { schemaVersion: 1, id: 'SES-test', feature: plan.featureId, requirements: ['REQ-a'], risks: ['RISK-REQ-a'] } as const;
  const input = withFeature({
    ...snapshot, questions: [source(questionPath, design)], charters: [source('qa/exploratory/test.md', charter)],
  }, { designModes: [{ mode: 'exploratory-sbtm', externalCharter: charter.id }] });
  const joint = approval(input, 'gate1+2', 1);
  const { cwd, review } = await workspace({
    [featurePath]: input.feature.bytes, [questionPath]: JSON.stringify({ ...design, answer: '' }),
    [jointPath]: JSON.stringify({ ...joint, audit: audit(joint.inputHashes), questions: [design.id] }),
  });
  expect((await review('gate1')).previous?.gate1).toMatchObject({ validity: 'unverified', issues: [] });
  await rm(join(cwd, questionPath));
  expect((await review('gate1')).previous?.gate1).toMatchObject({
    validity: 'stale',
    issues: [{ code: 'audit_inputs_changed' }, { code: 'inputs_changed' }, { code: 'undefined_reference', id: design.id }],
  });
});

test('checks only the selected feature’s readable records while its design is invalid', () => {
  const other = 'FEAT-unrelated';
  const open = {
    schemaVersion: 1, id: 'Q-open', feature: plan.featureId, scope: 'design', status: 'open',
    question: '例外時の扱い', source: 'undefined_spec',
  } as const;
  const input = {
    featureId: plan.featureId, gate: 'gate1+2', diagnostics: [], snapshot: undefined,
    partial: { plan, incompleteness: [source(waiverPath, { ...waiver, feature: other })] },
    questions: [source('qa/questions/Q-open.yaml', open), source(questionPath, { ...question, feature: other })],
  } as const;
  const result = calculateReview(input, Date.parse(waiver.revisitAt));
  expect(result.issues).toStrictEqual([{ code: 'open_question', id: open.id }]);
  expect(result.incompleteness).toStrictEqual([]);
  expect(result.questions).toStrictEqual([{ ...open, path: 'qa/questions/Q-open.yaml' }]);
  expect(result).not.toHaveProperty('reviewHash');
  expect(() => calculateReview(input, Number.NaN)).toThrow('基準時刻が不正です');
  const foreign = calculateReview({ ...input, featureId: other }, now);
  expect(foreign.issues).toStrictEqual([{ code: 'foreign_reference', id: plan.featureId }]);
  expect(foreign).not.toHaveProperty('plan');
});

test('a pure plan reassessment checks both document sets and the audit from the saved approval', () => {
  const request = { featureId: plan.featureId, gate: 'gate1', diagnostics: [] } as const;
  const complete = { ...snapshot, questions: [source(questionPath, question)], incompleteness: [source(waiverPath, waiver)] };
  const joint = approval(complete, 'gate1+2', 1);
  for (const input of [complete, { ...complete, questions: [] }, { ...complete, incompleteness: [] },
    { ...complete, questions: [source(questionPath, { ...question, feature: 'FEAT-other' })] },
    { ...complete, incompleteness: [source(waiverPath, { ...waiver, feature: 'FEAT-other' })] },
  ]) {
    const result = calculateReview({ ...request, snapshot: { ...input, decisions: [joint] } }, now);
    expect(result.previous?.gate1).toStrictEqual(input === complete
      ? { decision: joint, validity: 'unverified', issues: [] }
      : { decision: joint, validity: 'stale', issues: [{ code: 'inputs_changed' }] });
  }
  const invalid = { ...joint, audit: { ...audit(joint.inputHashes), iterationCount: -1 } };
  const result = calculateReview({ ...request, snapshot: { ...complete, decisions: [invalid] } }, now);
  expect(result.previous?.gate1).toMatchObject({ validity: 'stale', issues: [{ code: 'audit_invalid' }] });
  const unknown = { ...joint, inputHashes: { ...joint.inputHashes, 'unknown.yaml': hash('旧版') } };
  expect(calculateReview({ ...request, snapshot: { ...complete, decisions: [unknown] } }, now).previous?.gate1)
    .toMatchObject({ validity: 'stale', issues: [{ code: 'inputs_changed' }] });
});

test.each([questionPath, waiverPath])('confirms a change of owner or scope at %s without an explicit decision reference', async path => {
  const joint = approval({
    ...snapshot, questions: [source(questionPath, question)], incompleteness: [source(waiverPath, waiver)],
  }, 'gate1+2', 1);
  const { cwd, review } = await workspace({
    [questionPath]: JSON.stringify(question), [waiverPath]: JSON.stringify(waiver),
    [jointPath]: JSON.stringify({ ...joint, audit: audit(joint.inputHashes) }),
    'qa/features/other.yaml': featureText.replace('FEAT-order', 'FEAT-other').replace('REQ-a', 'REQ-b'),
  });
  expect((await review('gate1')).previous?.gate1).toMatchObject({ validity: 'unverified', issues: [] });
  for (const change of [{ feature: 'FEAT-other' }, { scope: 'design' }]) {
    await put(cwd, { [path]: JSON.stringify({ ...(path === questionPath ? question : waiver), ...change }) });
    for (const gate of ['gate1', 'gate1+2'] as const) {
      const result = await review(gate);
      expect(result.diagnostics).toStrictEqual([]);
      expect(result.previous?.gate1).toMatchObject({
        validity: 'stale', issues: [{ code: 'audit_inputs_changed' }, { code: 'inputs_changed' }],
      });
    }
  }
});

test('reports invalid plan and design fields together without repeating shared diagnostics', async () => {
  const { cwd, review } = await workspace({ [featurePath]: JSON.stringify({
    ...JSON.parse(featureText), title: '', unknown: 1, structuredModel: { threshold: 0.5 },
  }) });
  const checked = await checkWorkspace(await openArtifactReader(cwd), { scope: plan.featureId });
  const combined = await review('gate1+2');
  const pointers = ['/title', '/unknown', '/structuredModel/threshold'];
  expect(combined.diagnostics.map(d => d.pointer).sort()).toStrictEqual(pointers.sort());
  expect(combined.diagnostics).toEqual(expect.arrayContaining(checked.diagnostics.filter(d => pointers.includes(d.pointer))));
  expect(combined).not.toHaveProperty('reviewHash');
  expect((await review('gate1')).diagnostics.map(d => d.pointer).sort()).toStrictEqual(['/title', '/unknown']);
});

test('reserves a previous path only while the draft can still belong to this feature', async () => {
  const design = { ...question, scope: 'design' as const };
  const joint = approval({ ...snapshot, questions: [source(questionPath, design)] }, 'gate1+2', 1);
  const { cwd, review } = await workspace({
    [questionPath]: 'answer: [', [jointPath]: JSON.stringify({ ...joint, audit: audit(joint.inputHashes) }),
    'qa/features/other.yaml': featureText.replace('FEAT-order', 'FEAT-other').replace('REQ-a', 'REQ-b'),
  });
  const unknown = await review('gate1');
  expect(unknown.diagnostics).toMatchObject([{ code: 'yaml_syntax', path: questionPath }]);
  expect(unknown.previous?.gate1).toMatchObject({ validity: 'unverified', issues: [] });
  await put(cwd, { [questionPath]: JSON.stringify(design) });
  expect((await review('gate1')).previous?.gate1).toMatchObject({ validity: 'unverified', issues: [] });
  await put(cwd, { [questionPath]: JSON.stringify({ ...design, answer: '別の回答' }) });
  const edited = await review('gate1');
  expect(edited.reviewHash).toBeDefined();
  expect(edited.questions).toStrictEqual([]);
  expect(edited.previous?.gate1).toMatchObject({
    validity: 'stale', issues: [{ code: 'audit_inputs_changed' }, { code: 'inputs_changed' }],
  });
  await put(cwd, { [questionPath]: JSON.stringify({ ...design, answer: '', feature: 'FEAT-other' }) });
  expect((await review('gate1')).previous?.gate1).toMatchObject({
    validity: 'stale', issues: [{ code: 'audit_inputs_changed' }, { code: 'inputs_changed' }],
  });
});
