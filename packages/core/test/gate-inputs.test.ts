import { reviewGate } from '../src/gate-decisions.ts';
import { expect, test } from 'vitest';
import { answerHash, canonicalJson, checkAnswerHistory, projectInputHashes, selectGateInputs } from '../src/gate-inputs.ts';
import { featureText, file, hash, now, plan, project, question, snapshot, waiver } from './gate-fixtures.ts';

test('derives old and new answer versions from an ordered UTF-8 tuple', () => {
  const parts = ['answer-v1', 'Q-answer', 'はい\n"2点まで"', '契約書', '山田', '2026-02-21T01:02:03Z'];
  for (const operationId of [undefined, 'op-A', 'op-B']) {
    const item = { ...question, operationId };
    expect(answerHash(item)).toBe(hash(JSON.stringify([...parts, operationId ?? null])));
  }
  expect(answerHash({ ...question })).toBe(answerHash(question));
  expect(answerHash({ ...question, operationId: 'op-A' }))
    .not.toBe(answerHash({ ...question, operationId: 'op-B' }));
});

const projectHashes = {
  'qa/project.yaml#schemaVersion': hash('1'),
  'qa/project.yaml#commonAssumptions': hash('["日本国内"]'),
};
const planHashes = {
  ...projectHashes,
  'qa/project.yaml#exitCriteria': hash('[{"due":"2026-06-01","id":"EXIT-a","metric":"件","operator":"==","statement":"誤請求なし","target":0}]'),
  'qa/project.yaml#valueProfile': hash('{"impact":{"1":"軽微","2":"小","3":"中","4":"大","5":"重大"}}'),
};

test('selects only the project sections for the intended artifact', () => {
  expect(projectInputHashes(project, 'gate1')).toEqual(planHashes);
  expect(projectInputHashes(project, 'gate1+2')).toEqual(planHashes);
  expect(projectInputHashes(project, 'gate2')).toEqual(projectHashes);
  expect(projectInputHashes(project, 'proof')).toEqual(projectHashes);
  expect(projectInputHashes(project, 'gate4')).toEqual({
    ...projectHashes, 'qa/project.yaml#exitCriteria': planHashes['qa/project.yaml#exitCriteria'],
  });
  expect(projectInputHashes(project, 'execution')).toEqual({
    ...projectHashes,
    'qa/project.yaml#allowedEnvironments': hash('[{"key":"dev","urls":["https://dev.example.org"]}]'),
  });
});

const charter = {
  schemaVersion: 1, id: 'SES-test', feature: plan.featureId, requirements: ['REQ-a'], risks: ['RISK-REQ-a'],
} as const;
const related = {
  ...snapshot,
  questions: [
    { ...file('qa/questions/Q-p.yaml', '題\r\n'), value: question },
    { ...file('qa/questions/Q-d.yaml', '設計'), value: { ...question, id: 'Q-d', scope: 'design' as const } },
    { ...file('qa/questions/Q-x.yaml', '別'), value: { ...question, feature: 'FEAT-x' } },
  ],
  incompleteness: [
    { ...file('qa/incompleteness/INC-p.yaml', '見送り'), value: waiver },
    { ...file('qa/incompleteness/INC-d.yaml', '閉鎖'), value: { ...waiver, scope: 'design' as const, status: 'closed' as const } },
    { ...file('qa/incompleteness/INC-x.yaml', '別'), value: { ...waiver, feature: 'FEAT-x' } },
  ],
  charters: [
    { ...file('qa/exploratory/test.md', '冒頭\n本文'), value: charter },
    { ...file('qa/exploratory/x.md', '別'), value: { ...charter, feature: 'FEAT-x' } },
  ],
};

test('selects plan bytes by scope and all design bytes by owner, ignoring cached digests', () => {
  const planFiles = {
    'qa/questions/Q-p.yaml': hash('題\r\n'),
    'qa/incompleteness/INC-p.yaml': hash('見送り'),
  };
  const designFiles = {
    ...planFiles,
    'qa/features/order.yaml': hash(featureText),
    'qa/incompleteness/INC-d.yaml': hash('閉鎖'),
    'qa/exploratory/test.md': hash('冒頭\n本文'),
    'qa/questions/Q-d.yaml': hash('設計'),
  };
  const input = { ...related, feature: { ...snapshot.feature, sha256: 'a'.repeat(64) } };
  const selected = selectGateInputs(input, 'gate1');
  const normalized = '{"featureId":"FEAT-order","requirements":[{"id":"REQ-a","risk":{"impact":1,"probability":2},"source":{"ref":"注文規約","text":"商品を注文できる","version":"v2"},"summary":"注文を登録する"}],"schemaVersion":1,"tailoring":"light-brief","title":"注文","watchPaths":["src/**"]}';
  expect(selected).toStrictEqual({
    inputHashes: Object.assign(Object.create(null), planHashes, planFiles, { 'qa/features/order.yaml#plan': hash(normalized) }),
    questions: [related.questions[0]], incompleteness: [related.incompleteness[0]], charters: [],
  });
  for (const target of ['gate2', 'gate1+2', 'proof'] as const) {
    expect(selectGateInputs(input, target)).toStrictEqual({
      inputHashes: Object.assign(Object.create(null), target === 'gate1+2' ? planHashes : projectHashes, designFiles),
      questions: related.questions.slice(0, 2), incompleteness: related.incompleteness.slice(0, 2),
      charters: [related.charters[0]],
    });
  }
});

test('ignores formatting and design only for the plan, but binds plan fields and paths', () => {
  const { feature } = snapshot;
  const reformatted = {
    ...feature, bytes: Buffer.from(JSON.stringify({ ...JSON.parse(featureText), designModes: [] }, null, 2)),
    plan: Object.fromEntries(Object.entries(plan).reverse()) as unknown as typeof plan,
    design: { schemaVersion: 1, designModes: [] } as const,
  };
  for (const gate of ['gate1', 'gate2', 'gate1+2', 'proof'] as const) {
    const hashes = selectGateInputs(snapshot, gate).inputHashes;
    const after = selectGateInputs({ ...snapshot, feature: reformatted }, gate).inputHashes;
    if (gate === 'gate1') expect(after).toEqual(hashes);
    else expect(after).not.toEqual(hashes);
    const renamed = { ...feature, path: 'qa/features/b.yaml' };
    expect(selectGateInputs({ ...snapshot, feature: renamed }, gate).inputHashes).not.toEqual(hashes);
  }
  const requirement = plan.requirements[0]!;
  for (const patch of [
    { title: '別の題名' }, { watchPaths: ['lib/**'] }, { tailoring: 'standard-e2e' as const },
    { requirements: [{ ...requirement, source: { ...requirement.source, version: 'v3' } }] },
    { requirements: [{ ...requirement, allocation: { formalZ3Mr: false, shiftLeftTarget: 'pbt', systemVerification: [] } }] },
    { formalTargets: [{ modelId: 'MODEL-order', functionId: 'total', requirements: ['REQ-a'], policy: 'required' as const }] },
    { lightBrief: { requirements: ['REQ-a'], reason: '限定', deferredScope: '海外', alternativeVerification: '手動' } },
  ]) {
    const changed = { ...feature, plan: { ...plan, ...patch } };
    expect(selectGateInputs({ ...snapshot, feature: changed }, 'gate1').inputHashes)
      .not.toEqual(selectGateInputs(snapshot, 'gate1').inputHashes);
  }
});

test('normalizes nested JSON without losing nulls, arrays or object keys', () => {
  const value = { z: [null, 'x', 3, { b: true, a: 2 }], a: '先頭' };
  expect(() => canonicalJson(value)).not.toThrow();
  expect(canonicalJson(value)).toBe('{"a":"先頭","z":[null,"x",3,{"a":2,"b":true}]}');
  expect(() => selectGateInputs(related, 'gate1')).not.toThrow();
});

test('rejects non-JSON roots', () => {
  expect(() => canonicalJson(undefined)).toThrow(TypeError);
  expect(() => canonicalJson(undefined)).toThrow(/JSON/);
});

test('includes only nonempty retired requirements in the individual Gate 1 digest', () => {
  const original = selectGateInputs(snapshot, 'gate1').inputHashes;
  function withRetired(retired: NonNullable<typeof plan.retired>) {
    const bytes = Buffer.from(JSON.stringify({ ...JSON.parse(featureText), retired }));
    const feature = { ...snapshot.feature, bytes, plan: { ...plan, retired } };
    const input = { ...snapshot, feature };
    for (const target of ['gate2', 'gate1+2', 'proof'] as const) {
      expect(selectGateInputs(input, target).inputHashes[feature.path]).toBe(hash(bytes));
    }
    return selectGateInputs(input, 'gate1').inputHashes;
  }
  expect(withRetired({ sessions: ['SES-old'], defeaters: ['DEF-old'] })).toEqual(original);
  expect(withRetired({ models: ['MODEL-1'] })).toEqual(original);
  expect(withRetired({ models: [], requirements: [] })).toEqual(original);
  const retired = { requirements: ['REQ-old'] };
  const changed = withRetired(retired);
  expect(changed).not.toEqual(original);
  expect(changed).not.toEqual(withRetired({ requirements: ['REQ-other'] }));
  expect(withRetired({ ...retired, models: ['MODEL-1'], sessions: ['SES-run'] })).toEqual(changed);
});

test('checks only defined operation IDs when called directly with legacy answers', () => {
  const { id, answer, rationale, decidedBy, answeredAt } = question;
  const legacy = {
    answer, rationale, decidedBy, answeredAt,
    answerHash: hash(JSON.stringify(['answer-v1', id, answer, rationale, decidedBy, answeredAt, null])),
  };
  expect(checkAnswerHistory({ ...question, history: [legacy] })).toStrictEqual([]);
  expect(checkAnswerHistory({ ...question, history: [legacy, { ...legacy, answer: '変更後' }] }))
    .toStrictEqual([{ code: 'answer_hash_mismatch', id }]);
});

test('rejects stale answer digests and reused operation IDs, including the current answer', () => {
  const { answer, rationale, decidedBy, answeredAt } = question;
  const legacy = { answer, rationale, decidedBy, answeredAt, answerHash: answerHash(question) };
  const version = (operationId: string) => ({
    ...legacy, operationId, answerHash: answerHash({ ...question, operationId }),
  });
  const updated = { ...question, operationId: 'now', history: [legacy, version('then')] };
  const assess = (history: typeof updated.history) => reviewGate({
    ...snapshot, questions: [{
      ...file('qa/questions/Q-answer.yaml', JSON.stringify({ ...updated, history })),
      value: { ...updated, history },
    }],
  }, now, 'gate1').issues;
  expect(assess(updated.history)).toStrictEqual([]);
  expect(assess([{ ...legacy, answer: '変更後' }])).toStrictEqual([{ code: 'answer_hash_mismatch', id: question.id }]);
  expect(assess([version('then'), version('then')])).toStrictEqual([{ code: 'operation_id_reused', id: question.id }]);
  expect(assess([version('now')])).toStrictEqual([{ code: 'operation_id_reused', id: question.id }]);
});

test.each(['feature', 'charter'])('uses the initial %s name for both uniqueness and proof hashes', field => {
  let reads = 0;
  const selected = related.charters[0]!;
  const other = related.charters[1]!;
  const input = field === 'feature'
    ? { ...related, feature: { ...related.feature, get path() { return reads++ ? 'qa/other' : related.feature.path; } } }
    : { ...related, charters: [{ ...selected, get path() { return reads++ ? other.path : selected.path; } }, other] };
  expect(selectGateInputs(input, 'proof')).toStrictEqual(selectGateInputs(related, 'proof'));
});
