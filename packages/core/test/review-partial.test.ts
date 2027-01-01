import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { answerHash, calculateReview, openArtifactReader, readReviewInput, type ReviewRequest } from '../src/index.ts';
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

test.each(['gate2', 'gate1+2'] as const)('does not infer an empty design or proof exemption for an invalid %s design', async gate => {
  const formal = watched(['src/**'], 'required').feature;
  const raw = JSON.parse(Buffer.from(formal.bytes).toString());
  const { cwd, review } = await workspace({
    [featurePath]: JSON.stringify({ ...raw, defeaters: 'draft' }),
    [questionPath]: JSON.stringify(question),
    [waiverPath]: JSON.stringify({ ...waiver, scope: 'design' }),
  });
  const result = await review(gate, Date.parse(waiver.revisitAt));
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
