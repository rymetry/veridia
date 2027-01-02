import type { DecisionRecord, GateKind } from '@veridia/schema';
import { mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import {
  calculateReview, evaluateGateCandidate, openArtifactReader, readReviewInput, type GateSnapshot,
} from '../src/index.ts';
import { approval, downgrade, watched, withFeature } from './gate-approval-fixtures.ts';
import { audit, decision, featureText, file, now, plan, project, question, snapshot, waiver } from './gate-fixtures.ts';
import { git, gitEnvironment } from './git.ts';
import { emptyWorkspace, put, type Files } from './workspace.ts';

type Unread = NonNullable<GateSnapshot['unparsed']>[number];

const featurePath = snapshot.feature.path;
const questionPath = 'qa/questions/Q-answer.yaml';
const waiverPath = 'qa/incompleteness/INC-waiver.yaml';
const rejectionPath = 'qa/decisions/GATE1-3.yaml';
const unverified = { validity: 'unverified', issues: [] };
const changed = { validity: 'stale', issues: [{ code: 'inputs_changed' }] };

function rejection(gate: GateKind, index: number): DecisionRecord {
  return { ...decision(gate, index), outcome: 'rejected' };
}

function source<T>(path: string, value: T) {
  return { ...file(path, JSON.stringify(value)), value };
}

function missing(path: string, category: Unread['category']): Unread {
  return { path, category, ownerFeatureId: null, scope: null };
}

const first = approval(snapshot, 'gate1', 1);
const second = approval({ ...snapshot, decisions: [first] }, 'gate2', 2);
const approved = { ...snapshot, decisions: [first, second] };

function review(input: GateSnapshot, gate: GateKind, unparsed: readonly Unread[] = [], at = now) {
  return calculateReview({ featureId: plan.featureId, gate, diagnostics: [], snapshot: { ...input, unparsed } }, at);
}

async function workspace(files: Files = {}, repository = true) {
  const cwd = await emptyWorkspace();
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const env = { ...gitEnvironment(join(cwd, '.git')), GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1' };
  await put(cwd, {
    'qa/project.yaml': JSON.stringify(project), [featurePath]: featureText, 'src/order.ts': 'register()', ...files,
  });
  if (repository) {
    git(cwd, 'init', '-q');
    git(cwd, 'config', 'core.autocrlf', 'false');
  }
  const commit = () => {
    git(cwd, 'add', '--all');
    git(cwd, 'commit', '-qm', 'records');
  };
  async function read(gate: GateKind = 'gate2') {
    return readReviewInput(await openArtifactReader(cwd), { cwd, env, gate, featureId: plan.featureId });
  }
  async function inspect(gate: GateKind = 'gate2') {
    return calculateReview(await read(gate), now);
  }
  async function approve(gate: GateKind, index: number) {
    const { snapshot: input } = await read(gate);
    const record = approval(input!, gate, index);
    await put(cwd, { ['qa/decisions/' + record.id + '.yaml']: JSON.stringify(record) });
  }
  if (repository) commit();
  await approve('gate1', 1);
  await approve('gate2', 2);
  if (repository) commit();
  const omit = (...paths: string[]) =>
    git(cwd, 'sparse-checkout', 'set', '--no-cone', '/*', ...paths.map(path => '!/' + path));
  return { cwd, commit, inspect, omit, read };
}

type Result = ReturnType<typeof review>;

function valid(result: Result) {
  expect.soft(result.previous?.gate1).toMatchObject({ validity: 'valid', issues: [] });
  expect.soft(result.previous?.gate2).toMatchObject({ validity: 'valid', issues: [] });
  expect.soft(result.comparison?.inputs).toBe('match');
  expect.soft(result.prerequisiteDecisionId).toBe('GATE1-1');
}

function unknown(result: Result) {
  expect.soft(result.previous?.gate1).toMatchObject(unverified);
  expect.soft(result.previous?.gate2).toMatchObject(unverified);
  expect.soft(result.comparison?.inputs).toBe('unavailable');
  expect.soft(result.prerequisiteDecisionId).toBeUndefined();
  expect.soft(result.issues).toContainEqual({ code: 'gate1_required' });
  expect.soft(result).not.toHaveProperty('reviewHash');
}

const draft = JSON.stringify({ ...rejection('gate1', 3), decidedBy: '' });
test.each([
  ['syntax error', draft.slice(0, -1)], ['invalid field', draft],
  ['unreadable owner', draft.replace(plan.featureId, 'order')],
  ['misleading scope', JSON.stringify({ ...JSON.parse(draft), scope: 'design' })],
] as const)('does not restore an approval past a rejection with a %s', async (_, text) => {
  const { cwd, inspect } = await workspace({}, false);
  valid(await inspect());
  await put(cwd, { [rejectionPath]: text });
  unknown(await inspect());
  const planning = await inspect('gate1');
  expect(planning.previous?.gate1).toMatchObject(unverified);
  expect(planning.comparison?.inputs).toBe('unavailable');
  await put(cwd, { [rejectionPath]: JSON.stringify(rejection('gate1', 3)) });
  const rejected = await inspect();
  expect(rejected.previous?.gate1).toMatchObject({ validity: 'invalid', issues: [{ code: 'rejected' }] });
  expect(rejected.previous?.gate2).toMatchObject({ validity: 'stale', issues: [{ code: 'prerequisite_changed' }] });
});

test('does not restore an approval past entries that cannot be opened as decisions', async () => {
  const { cwd, inspect } = await workspace({}, false);
  await mkdir(join(cwd, 'archive'));
  // Windows でも権限なしで作れるよう、ディレクトリへのジャンクションを使う。
  await symlink(join(cwd, 'archive'), join(cwd, rejectionPath), 'junction');
  unknown(await inspect());
  await rm(join(cwd, rejectionPath));
  await put(cwd, { 'qa/decisions/GATE1-3.yml': JSON.stringify(rejection('gate1', 3)) });
  unknown(await inspect());
});

test('confines an invalid decision to the feature it names', async () => {
  const { cwd, inspect } = await workspace({}, false);
  await put(cwd, {
    'qa/features/other.yaml': featureText.replace(plan.featureId, 'FEAT-other').replace('REQ-a', 'REQ-b'),
    [rejectionPath]: draft.replace(plan.featureId, 'FEAT-other'),
  });
  const result = await inspect();
  expect(result.diagnostics).toStrictEqual([]);
  valid(result);
});

test('reports a sparse-omitted rejection, approval or question as unread until it is restored', async () => {
  const { cwd, commit, inspect, omit } = await workspace();
  valid(await inspect());

  omit('qa/decisions/GATE1-1.yaml');
  unknown(await inspect());
  omit('qa/decisions/');
  const absent = await inspect();
  unknown(absent);
  expect(absent.previous).toStrictEqual({ gate1: unverified, gate2: unverified });
  git(cwd, 'sparse-checkout', 'disable');
  valid(await inspect());

  const open = {
    schemaVersion: 1, id: 'Q-open', feature: plan.featureId, scope: 'plan', status: 'open',
    source: 'undefined_spec', question: '注文を中止できるか',
  };
  await put(cwd, { 'qa/questions/Q-open.yaml': JSON.stringify(open) });
  commit();
  expect((await inspect()).previous).toMatchObject({ gate1: { validity: 'stale' }, gate2: { validity: 'stale' } });
  omit('qa/questions/Q-open.yaml');
  unknown(await inspect());
  git(cwd, 'sparse-checkout', 'disable');

  await rm(join(cwd, 'qa/questions/Q-open.yaml'));
  await put(cwd, { [rejectionPath]: JSON.stringify(rejection('gate1', 3)) });
  commit();
  expect((await inspect()).previous).toMatchObject({ gate1: { validity: 'invalid' }, gate2: { validity: 'stale' } });
  omit('qa/decisions/GATE1-3.yaml');
  unknown(await inspect());
  git(cwd, 'sparse-checkout', 'disable');
  expect((await inspect()).previous).toMatchObject({ gate1: { validity: 'invalid' }, gate2: { validity: 'stale' } });
});

test('separates an omitted recorded answer from a changed or deleted one', async () => {
  const other = 'qa/questions/Q-other.yaml';
  const text = JSON.stringify({ ...question, id: 'Q-other' });
  const { cwd, inspect, omit } = await workspace({ [questionPath]: JSON.stringify(question), [other]: text });
  valid(await inspect());
  omit(questionPath);
  unknown(await inspect());
  expect((await inspect('gate1')).previous?.gate1).toMatchObject(unverified);

  for (const change of [() => put(cwd, { [other]: text + '\n' }), () => rm(join(cwd, other))]) {
    await change();
    const result = await inspect();
    expect(result.previous).toMatchObject({
      gate1: changed, gate2: { validity: 'stale', issues: [{ code: 'inputs_changed' }, { code: 'prerequisite_changed' }] },
    });
    expect(result.prerequisiteDecisionId).toBeUndefined();
  }
  await put(cwd, { [other]: text });
  await rm(join(cwd, 'qa/decisions/GATE1-1.yaml'));
  expect((await inspect()).previous).toMatchObject({
    gate1: { validity: 'none', issues: [] },
    gate2: { validity: 'stale', issues: [{ code: 'undefined_reference', id: 'GATE1-1' }, { code: 'prerequisite_changed' }] },
  });
});

test.each([
  ...[questionPath, featurePath, 'qa/project.yaml', 'qa/decisions/GATE1-1.yaml'].map(path => [path, path] as const),
  [questionPath, 'qa/questions/Q-Answer.yaml'], [featurePath, 'qa/features/Order.yaml'],
  ['qa/project.yaml', 'qa/Project.yaml'], ['qa/decisions/GATE1-1.yaml', 'qa/decisions/Gate1-1.yaml'],
] as const)('does not trust identical content of %s while %s has an unresolved conflict', async (current, path) => {
  const { cwd, commit, inspect } = await workspace({ [questionPath]: JSON.stringify(question) });
  const recorded = await readFile(join(cwd, current));
  if (path !== current) {
    git(cwd, 'mv', current, 'moving');
    git(cwd, 'mv', 'moving', path);
    git(cwd, 'commit', '-qm', 'rename');
  }
  git(cwd, 'checkout', '-qb', 'one');
  await put(cwd, { [path]: 'one\n' });
  commit();
  git(cwd, 'checkout', '-qb', 'two', 'HEAD^');
  await put(cwd, { [path]: 'two\n' });
  commit();
  expect(() => git(cwd, 'merge', '--no-edit', 'one')).toThrow();
  await rename(join(cwd, path), join(cwd, current));
  await writeFile(join(cwd, current), recorded);
  const conflicted = await inspect();
  expect(conflicted.diagnostics).toMatchObject([{ path, message: 'Git の競合が未解決です' }]);
  unknown(conflicted);
  git(cwd, 'rm', '-q', '--cached', '--', path);
  git(cwd, 'add', '--', current);
  valid(await inspect());
});

test('does not claim that approvals are valid or absent when the index cannot be read', async () => {
  const { cwd, inspect, read } = await workspace();
  await writeFile(join(cwd, '.git/index'), 'broken');
  const input = await read();
  expect(input.snapshot?.unparsed).toEqual(expect.arrayContaining([
    expect.objectContaining({ category: 'project', path: 'qa/project.yaml' }),
    expect.objectContaining({ category: 'questions', path: 'qa/questions' }),
    expect.objectContaining({ category: 'decisions', path: 'qa/decisions' }),
  ]));
  const result = calculateReview(input, now);
  expect(result.previous?.gate1).toMatchObject(unverified);
  expect(result.previous?.gate2).toMatchObject({ validity: 'unverified', issues: [{ code: 'code_unavailable' }] });
  expect(result.comparison?.inputs).toBe('unavailable');
  expect(result.prerequisiteDecisionId).toBeUndefined();
  expect(result).not.toHaveProperty('reviewHash');
  await rm(join(cwd, 'qa/decisions'), { recursive: true });
  expect((await inspect()).previous).toStrictEqual({ gate1: unverified, gate2: unverified });
});

test('limits unread sources to the gates and the feature they can affect', () => {
  for (const source of [
    missing('qa/features/other.yaml', 'features'),
    { ...missing('qa/decisions/GATE1-9.yaml', 'decisions'), ownerFeatureId: 'FEAT-other' },
  ]) valid(review(approved, 'gate2', [source]));

  const charters = [missing('qa/exploratory', 'exploratory')];
  const design = review(approved, 'gate2', charters);
  expect(design.previous?.gate1).toMatchObject({ validity: 'valid', issues: [] });
  expect(design.previous?.gate2).toMatchObject(unverified);
  expect(design.comparison?.inputs).toBe('unavailable');
  expect(design.prerequisiteDecisionId).toBe('GATE1-1');
  expect(design).not.toHaveProperty('reviewHash');
  const planning = review(approved, 'gate1', charters);
  expect(planning.previous?.gate1).toMatchObject({ validity: 'valid', issues: [] });
  expect(planning.comparison?.inputs).toBe('match');
  expect(planning.reviewHash).toBeDefined();

  for (const source of [
    missing('qa/project.yaml', 'project'), missing('qa/features', 'features'), missing(featurePath, 'features'),
    missing('qa/questions', 'questions'), missing(waiverPath, 'incompleteness'), missing('qa/decisions', 'decisions'),
    { ...missing(questionPath, 'questions'), scope: 'design' as const },
  ]) {
    unknown(review(approved, 'gate2', [source]));
    expect(review(approved, 'gate1', [source])).not.toHaveProperty('reviewHash');
  }
});

test.each([
  [featurePath, 'qa/features/Order.yaml'], ['qa/features/Order.yaml', featurePath],
])('does not trust the feature file %s while %s is unread', (path, other) => {
  const input = { ...snapshot, feature: { ...snapshot.feature, path } };
  const decisions = [approval(input, 'gate1', 1)];
  const saved = { ...input, decisions: [...decisions, approval({ ...input, decisions }, 'gate2', 2)] };
  valid(review(saved, 'gate2', [missing('qa/features/other.yaml', 'features')]));
  unknown(review(saved, 'gate2', [missing(other, 'features')]));
});

test('never approves a candidate while a related source is unread', () => {
  const candidate = approval(approved, 'gate2', 4);
  const evaluate = (unparsed: Unread[]) => evaluateGateCandidate({ ...approved, unparsed }, now, candidate);
  expect(evaluate([])).toMatchObject({ validity: 'valid', issues: [] });
  for (const source of [missing(rejectionPath, 'decisions'), missing('qa/questions', 'questions')]) {
    expect(evaluate([source])).toMatchObject(unverified);
  }
});

test('treats unread records as neither deleted nor undefined references', () => {
  const sources = { questions: [source(questionPath, question)], incompleteness: [source(waiverPath, waiver)] };
  const input = { ...snapshot, ...sources };
  for (const gate of ['gate1', 'gate1+2'] as const) {
    const record = { ...approval(input, gate, 1), questions: [question.id], incompleteness: [waiver.id] };
    const without = { ...snapshot, decisions: [record] };
    const unread = [missing('qa/questions', 'questions'), missing(waiverPath, 'incompleteness')];
    for (const requested of ['gate1', 'gate1+2'] as const) {
      expect(review(without, requested, unread).previous?.gate1).toMatchObject(unverified);
      expect(review(without, requested, unread.slice(0, 1)).previous?.gate1).toMatchObject({
        validity: 'stale', issues: [{ code: 'inputs_changed' }, { code: 'undefined_reference', id: waiver.id }],
      });
    }
    const edited = [source(questionPath, { ...question, answer: '変更後の回答' })];
    expect(review({ ...without, questions: edited }, 'gate1', unread).previous?.gate1).toMatchObject(changed);
    // 大小文字だけの改名も入力の変更なので、別の表記の未読では元の記録が残るとはみなさない。
    for (const other of ['qa/questions/Q-answer', 'qa/questions/Q-Answer.yaml']) {
      expect(review(without, 'gate1', [missing(other, 'questions'), unread[1]!]).previous?.gate1).toMatchObject(changed);
    }
    const rejected = { ...record, outcome: 'rejected' as const };
    expect(review({ ...snapshot, decisions: [rejected] }, 'gate1', unread).previous?.gate1)
      .toMatchObject({ validity: 'invalid', issues: [{ code: 'rejected' }] });
  }
});

test('does not take an invalid record with an unchanged body for a deleted reference', async () => {
  const { cwd, inspect } = await workspace({}, false);
  const text = JSON.stringify({ ...question, answer: '' });
  await put(cwd, { [questionPath]: text });
  const record = {
    ...first, questions: [question.id], inputHashes: approval({
      ...snapshot, questions: [{ ...file(questionPath, text), value: question }],
    }, 'gate1', 1).inputHashes,
  };
  await put(cwd, { 'qa/decisions/GATE1-1.yaml': JSON.stringify(record) });
  const result = await inspect();
  expect(result.diagnostics).toMatchObject([{ path: questionPath, pointer: '/answer' }]);
  expect(result.previous?.gate1).toMatchObject(unverified);
  await put(cwd, { 'qa/decisions/GATE1-1.yaml': JSON.stringify({ ...record, questions: [question.id, 'Q-gone'] }) });
  expect((await inspect()).previous?.gate1).toMatchObject({
    validity: 'stale', issues: [{ code: 'undefined_reference', id: 'Q-gone' }],
  });
});

test('requires a readable waiver, charter and defeater acceptance before declaring an approval stale', () => {
  const requirement = JSON.parse(featureText).requirements[0];
  const covered = { ...waiver, requirements: ['REQ-a'] };
  const brief = withFeature({ ...snapshot, incompleteness: [source(waiverPath, covered)] }, {
    requirements: [{ ...requirement, risk: { impact: 5, probability: 1, probabilityRationale: '手入力のみ' } }],
    lightBrief: { requirements: ['REQ-a'], reason: '単機能', deferredScope: '海外', alternativeVerification: '件数照合' },
  });
  const charter = { schemaVersion: 1, id: 'SES-test', feature: plan.featureId, requirements: ['REQ-a'], risks: ['RISK-REQ-a'] } as const;
  const charterPath = 'qa/exploratory/test.md';
  const exploratory = withFeature({ ...snapshot, charters: [source(charterPath, charter)] }, {
    designModes: [{ mode: 'exploratory-sbtm', externalCharter: charter.id }],
  });
  const accepted = { ...waiver, scope: 'design' as const, defeaters: ['DEF-1'] };
  const high = withFeature({ ...snapshot, incompleteness: [source(waiverPath, accepted)] }, {
    tailoring: 'standard-e2e', requirements: [{ ...requirement, risk: { impact: 5, probability: 5 } }],
    designModes: [{ mode: 'structured-model', id: 'MODEL-a', requirements: ['REQ-a'], risks: ['RISK-REQ-a'] }],
    structuredModel: {}, defeaters: [{ id: 'DEF-1', requirements: ['REQ-a'], doubt: '二重注文' }],
  });
  const decisions = missing('qa/decisions', 'decisions');
  for (const [input, gate, unread, code] of [
    [brief, 'gate1', missing(waiverPath, 'incompleteness'), 'light_brief_waiver_missing'],
    [exploratory, 'gate1+2', missing(charterPath, 'exploratory'), 'undefined_reference'],
    [high, 'gate2', missing(waiverPath, 'incompleteness'), 'defeater_unresolved'],
  ] as const) {
    const plans = gate === 'gate2' ? [approval(input, 'gate1', 1)] : [];
    const saved = approval({ ...input, decisions: plans }, gate, 2);
    const records = [...plans, { ...saved, audit: audit(saved.inputHashes) }];
    const which = gate === 'gate1' ? 'gate1' : 'gate2';
    const validity = (unparsed: Unread[], full: boolean) =>
      review({ ...input, decisions: records, ...(!full && { incompleteness: [], charters: [] }) }, gate, unparsed).previous?.[which];
    expect.soft(validity([], true)).toMatchObject({ validity: 'valid', issues: [] });
    for (const unrelated of [[], [decisions]]) {
      const result = validity(unrelated, false);
      expect.soft(result?.validity).toBe('stale');
      expect.soft(result?.issues).toContainEqual(expect.objectContaining({ code }));
    }
    expect.soft(validity([unread], false)).toMatchObject(unverified);
  }
});

test('keeps reasons that no unread source can remove', () => {
  const unread = [
    missing('qa/decisions', 'decisions'), missing('qa/questions', 'questions'),
    missing('qa/incompleteness', 'incompleteness'), missing('qa/exploratory', 'exploratory'),
    missing('qa/Project.yaml', 'project'), missing('qa/features/Order.yaml', 'features'),
  ];
  const inspect = (input: GateSnapshot, at?: number) => review(input, 'gate2', unread, at).previous;

  const rejected = { ...approved, decisions: [first, second, rejection('gate1', 3)] };
  expect(inspect(rejected)).toMatchObject({
    gate1: { validity: 'invalid', issues: [{ code: 'rejected' }] },
    gate2: { validity: 'stale', issues: [{ code: 'prerequisite_changed' }] },
  });
  const conflicting = { ...approved, decisions: [first, second, { ...first, id: 'GATE1-3' }] };
  expect(inspect(conflicting)).toMatchObject({
    gate1: { validity: 'invalid', issues: [{ code: 'decision_conflict' }] }, gate2: { validity: 'stale' },
  });
  expect(review(conflicting, 'gate1', unread).comparison?.inputs).toBe('conflict');
  const edited = { ...withFeature(approved, { title: '注文の変更' }) };
  expect(inspect(edited)).toMatchObject({ gate1: changed, gate2: { validity: 'stale' } });

  const refused = { ...snapshot, decisions: [{ ...second, outcome: 'rejected' as const }] };
  expect(inspect(refused)).toMatchObject({ gate1: unverified, gate2: { validity: 'invalid', issues: [{ code: 'rejected' }] } });
  const dangling = { ...snapshot, questions: [source(questionPath, { ...question, requirements: ['REQ-none'] })] };
  expect(inspect({ ...dangling, decisions: [approval(dangling, 'gate1', 1)] })?.gate1)
    .toMatchObject({ validity: 'stale', issues: [{ code: 'undefined_reference', id: 'REQ-none' }] });

  const due = { ...snapshot, incompleteness: [source(waiverPath, waiver)] };
  const expired = { ...due, decisions: [approval(due, 'gate1', 1)] };
  expect(inspect(expired)?.gate1).toMatchObject(unverified);
  expect(inspect(expired, Date.parse(waiver.revisitAt))?.gate1)
    .toMatchObject({ validity: 'stale', issues: [{ code: 'revisit_at_due', id: waiver.id }] });
});

test('distinguishes an unread prerequisite from one superseded by a later plan decision', () => {
  const unread = [missing('qa/decisions/GATE1-1.yaml', 'decisions')];
  const previous = (...decisions: DecisionRecord[]) => review({ ...snapshot, decisions }, 'gate2', unread).previous;
  const superseded = { validity: 'stale', issues: [{ code: 'prerequisite_changed' }] };
  const older = { ...first, id: 'GATE1-0', decidedAt: decision('gate1', 0).decidedAt };
  const conflicting = [older, { ...older, id: 'GATE1-8' }];
  expect(previous(...conflicting, second)).toMatchObject({
    gate1: { validity: 'invalid', issues: [{ code: 'decision_conflict' }] }, gate2: unverified,
  });
  const at = (index: number) => ({ ...first, id: 'GATE1-9', decidedAt: decision('gate1', index).decidedAt });
  expect(previous(second)).toMatchObject({ gate1: unverified, gate2: unverified });
  expect(previous(older, second)).toMatchObject({ gate1: unverified, gate2: unverified });
  expect(previous(second, at(2))?.gate2).toMatchObject(superseded);
  expect(previous(second, at(3))?.gate2).toMatchObject(superseded);
  expect(previous(second, rejection('gate1', 3))?.gate2).toMatchObject(superseded);
  expect(previous(first, second, at(3))?.gate2).toMatchObject(superseded);
  expect(review({ ...snapshot, decisions: [second] }, 'gate2').previous?.gate2).toMatchObject({
    validity: 'stale', issues: [{ code: 'undefined_reference', id: 'GATE1-1' }, { code: 'prerequisite_changed' }],
  });
});

test('withholds a policy regression until every decision it depends on has been read', () => {
  const required = watched(['src/**'], 'required');
  const initial = { ...approval(required, 'gate1', 1), questions: [question.id] };
  const weakened = watched(['src/**'], 'diagnostic', { ...downgrade, previousDecisionId: 'GATE1-1' });
  const lowered = { ...approval({ ...weakened, decisions: [initial] }, 'gate1', 2), questions: [question.id] };
  const last = watched(['src/**'], 'diagnostic', { ...downgrade, previousDecisionId: 'GATE1-2' });
  const answered = { ...last, questions: [source(questionPath, question)] };
  const latest = approval({ ...answered, decisions: [initial, lowered] }, 'gate1', 3);
  const inspect = (input: GateSnapshot, unread: Unread[]) => review(input, 'gate1', unread).previous?.gate1;

  const mapping = { from: { modelId: 'MODEL-order', functionId: 'total' }, to: [{ modelId: 'MODEL-order', functionId: 'sum' }] };
  const renamed = withFeature(required, {
    formalTargets: [{ ...required.feature.plan.formalTargets![0]!, functionId: 'sum' }],
    policyReview: { ...downgrade, previousDecisionId: 'GATE1-1', mappings: [mapping] },
  });
  const moved = approval({ ...renamed, decisions: [initial] }, 'gate1', 2);
  const again = approval({ ...renamed, decisions: [initial, moved] }, 'gate1', 3);
  const question1 = { questions: [source(questionPath, { ...question, scope: 'design' as const })] };
  expect(inspect({ ...renamed, ...question1, decisions: [initial, moved, again] }, [])).toMatchObject({ validity: 'valid', issues: [] });
  const headless = { ...renamed, decisions: [moved, again] };
  expect(inspect(headless, [])?.issues).toContainEqual({ code: 'policy_mapping_invalid', id: 'MODEL-order/total' });
  expect(inspect(headless, [missing('qa/decisions/GATE1-1.yaml', 'decisions')])).toMatchObject(unverified);

  const full = { ...answered, decisions: [initial, lowered, latest] };
  expect(inspect(full, [])).toMatchObject({ validity: 'valid', issues: [] });
  expect(inspect({ ...full, questions: [] }, [missing(questionPath, 'questions')])).toMatchObject(unverified);

  const partial = { ...answered, decisions: [initial, latest] };
  expect(inspect(partial, [])?.validity).toBe('stale');
  expect(inspect(partial, [missing('qa/decisions/GATE1-2.yaml', 'decisions')])).toMatchObject(unverified);
  expect(inspect({ ...partial, questions: [] }, [missing(questionPath, 'questions')])).toMatchObject({
    validity: 'stale', issues: expect.arrayContaining([{ code: 'undefined_reference', id: 'GATE1-2' }]),
  });
});

test('an unread charter cannot resolve an undefined requirement in a design review', () => {
  const input = { ...snapshot, questions: [source(questionPath, { ...question, requirements: ['REQ-none'] })] };
  const saved = approval(input, 'gate1+2', 1);
  const result = review({ ...input, decisions: [saved] }, 'gate1+2', [missing('qa/exploratory', 'exploratory')]);
  expect(result.previous?.gate2).toMatchObject({
    validity: 'stale', issues: [{ code: 'undefined_reference', id: 'REQ-none' }],
  });
});

test('compares a recorded design waiver by its bytes in a plan-only review', () => {
  const design = { ...waiver, scope: 'design' as const };
  const input = { ...snapshot, incompleteness: [source(waiverPath, design)] };
  const decisions = [approval(input, 'gate1+2', 1)];
  expect(review({ ...input, decisions }, 'gate1').previous?.gate1).toMatchObject(unverified);
  const updated = { ...design, description: '国外と離島を除く' };
  expect(review({ ...input, decisions, incompleteness: [source(waiverPath, updated)] }, 'gate1').previous?.gate1)
    .toMatchObject(changed);
});

test('does not hide a known duplicate decision when another decision is unread', () => {
  const foreign = { ...first, feature: 'FEAT-other' };
  const result = review({ ...snapshot, decisions: [first, foreign] }, 'gate1', [missing(rejectionPath, 'decisions')]);
  expect(result.previous?.gate1).toMatchObject({
    validity: 'stale', issues: [{ code: 'duplicate_id', id: first.id }],
  });
});

test('marks the current watch scope paths_unknown when decisions are sparse-omitted or malformed', async () => {
  // 1. Git: 監視範囲を縮小した後に決裁を未展開化すると、旧監視範囲を確定せず paths_unknown にする。
  const cwd = await emptyWorkspace();
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const env = { ...gitEnvironment(join(cwd, '.git')), GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1' };
  const withWatch = (watchPaths: readonly string[]) => JSON.stringify({ ...JSON.parse(featureText), watchPaths });
  await put(cwd, {
    'qa/project.yaml': JSON.stringify(project),
    [featurePath]: withWatch(['src/*.ts']),
    'src/a.ts': 'a\n',
    'src/b.ts': 'b\n',
  });
  git(cwd, 'init', '-q');
  git(cwd, 'config', 'core.autocrlf', 'false');
  git(cwd, 'add', '--all');
  git(cwd, 'commit', '-qm', 'initial');
  const read = (gate: GateKind = 'gate1+2') =>
    openArtifactReader(cwd).then(reader => readReviewInput(reader, { cwd, env, gate, featureId: plan.featureId }));
  const prior = approval((await read()).snapshot!, 'gate1+2', 1);
  await put(cwd, {
    ['qa/decisions/' + prior.id + '.yaml']: JSON.stringify(prior),
    [featurePath]: withWatch(['src/a.ts']),
  });
  git(cwd, 'add', '--all');
  git(cwd, 'commit', '-qm', 'narrow');

  git(cwd, 'sparse-checkout', 'set', '--no-cone', '/*', '!/qa/decisions/');
  const omitted = calculateReview(await read(), now);
  expect(omitted.watch).toStrictEqual({ ok: false, reason: 'paths_unknown' });
  expect(omitted.issues).toContainEqual({ code: 'paths_unknown' });
  expect(omitted).not.toHaveProperty('reviewHash');

  git(cwd, 'sparse-checkout', 'disable');
  const restored = calculateReview(await read(), now);
  expect(restored.watch).toMatchObject({
    ok: true,
    baseline: { previousPaths: ['src/*.ts'], currentPaths: ['src/a.ts'] },
    matches: ['src/a.ts', 'src/b.ts'],
  });
  expect(restored.reviewHash).toBeDefined();

  // 2. 非 Git: 唯一の旧決裁が構文不正なら watch.ok: true を返さず paths_unknown にする。
  const raw = await emptyWorkspace();
  onTestFinished(() => rm(raw, { recursive: true, force: true }));
  await put(raw, {
    'qa/project.yaml': JSON.stringify(project),
    [featurePath]: withWatch(['src/a.ts']),
    'src/a.ts': 'a\n',
    'qa/decisions/GATE12-1.yaml': 'schemaVersion: [\n',
  });
  const rawInput = await readReviewInput(await openArtifactReader(raw), {
    cwd: raw, env: {}, gate: 'gate1+2', featureId: plan.featureId,
  });
  const rawResult = calculateReview(rawInput, now);
  expect(rawResult.watch).toStrictEqual({ ok: false, reason: 'paths_unknown' });
  expect(rawResult.issues).toContainEqual({ code: 'paths_unknown' });
  expect(rawResult).not.toHaveProperty('reviewHash');
});

test('keeps independent comparison for a known previous approval while marking current watch paths_unknown', async () => {
  const { cwd, inspect } = await workspace({}, false);
  await put(cwd, { [rejectionPath]: draft.slice(0, -1) });
  const matched = await inspect('gate2');
  expect(matched.watch).toStrictEqual({ ok: false, reason: 'paths_unknown' });
  expect(matched.previous?.gate2).toMatchObject({
    validity: 'unverified', monitoring: { comparison: 'match', definition: 'unchanged' }, issues: [],
  });
  await put(cwd, { 'src/order.ts': 'changed()' });
  const drifted = await inspect('gate2');
  expect(drifted.watch).toStrictEqual({ ok: false, reason: 'paths_unknown' });
  expect(drifted.previous?.gate2).toMatchObject({
    validity: 'unverified', monitoring: { comparison: 'drift', definition: 'unchanged' },
    issues: [{ code: 'baseline_changed' }],
  });

  // 純粋計算でも未読決裁があれば Git / 非 Git ともに paths_unknown、別機能の未読決裁は無視する。
  const gitSnapshot: GateSnapshot = {
    ...snapshot,
    watch: { ...snapshot.watch, environment: { kind: 'git', source: 'HEAD', previousPaths: ['src/order.ts'] } },
  };
  for (const input of [snapshot, gitSnapshot]) {
    const blocked = review(input, 'gate1+2', [missing('qa/decisions', 'decisions')]);
    expect(blocked.watch).toStrictEqual({ ok: false, reason: 'paths_unknown' });
    expect(blocked.issues).toContainEqual({ code: 'paths_unknown' });
    const foreign = review(input, 'gate1+2', [{ ...missing('qa/decisions/GATE1-9.yaml', 'decisions'), ownerFeatureId: 'FEAT-other' }]);
    expect(foreign.watch).toMatchObject({ ok: true });
  }
});
