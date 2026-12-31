import {
  parseDecision, parseDesign, parseExternalCharter, parseIncompleteness, parsePlan, parseQuestion,
  type DecisionRecord, type ExternalCharterFrontmatter, type Parsed,
} from '@veridia/schema';
import { expect, test } from 'vitest';
import {
  evaluateGateCandidate, evaluateGateDecisions, evaluateGatePlan, extractFeatureIds,
  type GateSnapshot,
} from '../src/index.ts';
import { decision, file, hash, now, project, question, waiver } from './gate-fixtures.ts';

function parsed<T>(result: Parsed<T>) {
  if (!result.ok) expect.fail(JSON.stringify(result.problems));
  return result.value;
}

const requirement = { id: 'REQ-a', summary: '注文', risk: { impact: 1, probability: 2 } };
const raw = {
  schemaVersion: 1, featureId: 'FEAT-order', title: '注文', tailoring: 'light-brief',
  watchPaths: ['src/**'], requirements: [requirement, { ...requirement, id: 'REQ-b' }],
};
const structured = {
  id: 'MODEL-main', mode: 'structured-model', requirements: ['REQ-a'], risks: ['RISK-REQ-a'],
};
const inline = { ...structured, mode: 'exploratory-sbtm', id: 'SES-in' };
const external = { mode: 'exploratory-sbtm', externalCharter: 'SES-out' };
const charter = parsed(parseExternalCharter({
  schemaVersion: 1, id: external.externalCharter, feature: raw.featureId,
  requirements: ['REQ-a'], risks: ['RISK-REQ-a'],
}));

function assess(fields: object, charters: readonly ExternalCharterFrontmatter[] = []) {
  const document = { ...raw, ...fields };
  const input = {
    plan: parsed(parsePlan(document)), design: parsed(parseDesign(document)),
    nowMs: now, questions: [], incompleteness: [], charters,
  };
  expect(evaluateGatePlan({ ...input, gate: 'gate1' }).issues).toStrictEqual([]);
  const issues = evaluateGatePlan({ ...input, gate: 'gate2' }).issues;
  expect(evaluateGatePlan({ ...input, gate: 'gate1+2' }).issues).toStrictEqual(issues);
  return issues;
}

test('requires one body per declared model or inline charter and no others', () => {
  const missing = 'design_model_missing';
  const extra = 'undeclared_design_model';
  const designModes = [structured, inline];
  expect(assess({ designModes, tailoring: 'standard-e2e' })).toStrictEqual([
    { code: missing, id: structured.id }, { code: missing, id: inline.id },
  ]);
  const bodies = { structuredModel: {}, exploratoryCharters: { 'SES-in': {} } };
  expect(assess(bodies)).toStrictEqual([
    { code: extra, id: raw.featureId }, { code: extra, id: inline.id },
  ]);
  expect(assess({ designModes, ...bodies })).toStrictEqual([]);
  const typed = parsed(parseDesign({ ...raw, designModes, ...bodies }));
  expect(extractFeatureIds(parsed(parsePlan(raw)), typed).definitions).toStrictEqual([
    { id: 'REQ-a', kind: 'requirement', retired: false },
    { id: 'RISK-REQ-a', kind: 'risk', retired: false },
    { id: 'REQ-b', kind: 'requirement', retired: false },
    { id: 'RISK-REQ-b', kind: 'risk', retired: false },
    { id: 'FEAT-order', kind: 'feature', retired: false },
    { id: 'MODEL-main', kind: 'model', retired: false },
    { id: 'SES-in', kind: 'inlineSession', retired: false },
  ]);
});

test('keeps the origin of each charter and requires an exact external declaration', () => {
  const designModes = [inline, external];
  const fields = { designModes, exploratoryCharters: { 'SES-in': {} } };
  const extra = { code: 'undeclared_design_model', id: charter.id };
  expect(assess(fields, [charter])).toStrictEqual([]);
  expect(assess({}, [charter])).toStrictEqual([extra]);
  expect(assess({ designModes: [external], exploratoryCharters: { 'SES-out': {} } }, [charter]))
    .toStrictEqual([extra]);
  expect(assess(fields)).toStrictEqual([{ code: 'undefined_reference', id: charter.id }]);
  expect(assess({ ...fields, designModes: [inline, { ...external, externalCharter: inline.id }] }))
    .toStrictEqual([{ code: 'traceability_bypass', id: inline.id }]);
  expect(assess({ designModes: [external], retired: { sessions: [charter.id] } }))
    .toStrictEqual([{ code: 'retired_reference', id: charter.id }]);
  expect(assess({ ...fields, retired: { sessions: ['SES-OUT'] } }, [charter]))
    .toStrictEqual([{ code: 'duplicate_id', id: 'SES-OUT' }]);
  expect(assess({ ...fields, retired: { sessions: [charter.id] } }, [charter]))
    .toStrictEqual([{ code: 'duplicate_id', id: charter.id }]);
});

test('compares risk sets for inline and external envelopes only when references resolve', () => {
  const error = { code: 'traceability_bypass', id: structured.id };
  const verify = (requirements: string[], risks: string[]) =>
    assess({ designModes: [{ ...structured, requirements, risks }], structuredModel: {} });
  expect(verify(['REQ-a', 'REQ-b'], ['RISK-REQ-b', 'RISK-REQ-a'])).toStrictEqual([]);
  expect(verify(['REQ-a'], ['RISK-REQ-b'])).toStrictEqual([error]);
  expect(verify(['REQ-a', 'REQ-b'], ['RISK-REQ-a'])).toStrictEqual([error]);
  expect(verify(['REQ-a'], ['RISK-REQ-a', 'RISK-REQ-b'])).toStrictEqual([error]);
  expect(verify(['REQ-missing'], ['RISK-REQ-b'])).toStrictEqual([
    { code: 'undefined_reference', id: 'REQ-missing' },
  ]);
  expect(verify(['REQ-a'], ['RISK-REQ-missing'])).toStrictEqual([
    { code: 'undefined_reference', id: 'RISK-REQ-missing' },
  ]);
  expect(assess({ designModes: [external] }, [{ ...charter, risks: ['RISK-REQ-b'] }]))
    .toStrictEqual([{ ...error, id: charter.id }]);
  expect(assess({
    requirements: [...raw.requirements, { ...requirement, id: 'REQ-c' }], designModes: [external],
  }, [{
    ...charter, requirements: ['REQ-a', 'REQ-b'], risks: ['RISK-REQ-a', 'RISK-REQ-c'],
  }])).toStrictEqual([{ ...error, id: charter.id }]);
});

const resolved = {
  id: 'DEF-fixed', requirements: ['REQ-old'], doubt: '端数', resolution: 'resolved_by_spec_update',
  rationale: '端数を切り上げると明記した',
};
const retired = { requirements: ['REQ-old'], defeaters: ['DEF-old'] };

test('keeps resolved defeaters as history without excusing unknown requirements', () => {
  const defeaters = [resolved];
  expect(assess({ retired, defeaters })).toStrictEqual([]);
  expect(assess({ defeaters })).toStrictEqual([{ code: 'undefined_reference', id: 'REQ-old' }]);
  expect(assess({ retired, defeaters: [{ id: 'DEF-live', requirements: ['REQ-old'], doubt: '未解消' }] }))
    .toStrictEqual([{ code: 'retired_reference', id: 'REQ-old' }]);
});

function referencedApproval() {
  const document = { ...raw, retired, defeaters: [{ ...resolved, requirements: ['REQ-a'] }] };
  const feature = {
    ...file('qa/features/order.yaml', JSON.stringify(document)),
    plan: parsed(parsePlan(document)), design: parsed(parseDesign(document)),
  };
  const q = parsed(parseQuestion({ ...question, scope: 'design' }));
  const inc = parsed(parseIncompleteness({ ...waiver, scope: 'design', status: 'closed' }));
  const asked = { ...file('qa/questions/Q-answer.yaml', JSON.stringify(q)), value: q };
  const closed = { ...file('qa/incompleteness/INC-waiver.yaml', JSON.stringify(inc)), value: inc };
  const input: GateSnapshot = {
    feature, project, questions: [asked], incompleteness: [closed], decisions: [], charters: [],
    watch: { environment: { kind: 'non_git' }, files: [] },
  };
  const approval = parsed(parseDecision({
    ...decision('gate1+2', 1), formalTargets: [],
    questions: [q.id], incompleteness: [inc.id], defeaters: [resolved.id, 'DEF-old'],
    baseline: {
      method: 'raw', currentPaths: ['src/**'], previousPaths: [],
      digest: hash('{"currentPaths":["src/**"],"hashes":{},"method":"raw","previousPaths":[]}'),
    },
    inputHashes: {
      [feature.path]: hash(JSON.stringify(document)),
      [asked.path]: hash(JSON.stringify(q)), [closed.path]: hash(JSON.stringify(inc)),
      'qa/project.yaml#schemaVersion': hash('1'),
      'qa/project.yaml#commonAssumptions': hash('["日本国内"]'),
      'qa/project.yaml#exitCriteria': hash('[{"due":"2026-06-01","id":"EXIT-a","metric":"件","operator":"==","statement":"誤請求なし","target":0}]'),
      'qa/project.yaml#valueProfile': hash('{"impact":{"1":"軽微","2":"小","3":"中","4":"大","5":"重大"}}'),
    },
  }));
  return { input, approval };
}

function compare(input: GateSnapshot, record: DecisionRecord) {
  const proposed = evaluateGateCandidate(input, now, record);
  const saved = evaluateGateDecisions({ ...input, decisions: [record] }, now);
  expect(proposed).toStrictEqual(saved.gate2);
  expect(saved.gate2).toStrictEqual({
    ...saved.gate1, ...(record.outcome === 'approved' ? { monitoring: { comparison: 'match', definition: 'unchanged' } } : {}),
  });
  return { validity: proposed.validity, issues: proposed.issues };
}

test('rejects missing or mistyped decision references even when all input hashes match', () => {
  const { input, approval } = referencedApproval();
  expect(compare(input, approval)).toStrictEqual({ validity: 'valid', issues: [] });
  const broken = parsed(parseDecision({
    ...approval, questions: ['Q-no'], incompleteness: ['INC-no'], defeaters: ['DEF-no'],
  }));
  expect(compare(input, broken)).toStrictEqual({
    validity: 'stale',
    issues: ['Q-no', 'INC-no', 'DEF-no'].map((id) => ({ code: 'undefined_reference', id })),
  });
  expect(compare(input, { ...broken, outcome: 'rejected' })).toStrictEqual({
    validity: 'invalid',
    issues: [
      { code: 'rejected' },
      ...['Q-no', 'INC-no', 'DEF-no'].map((id) => ({ code: 'undefined_reference', id })),
    ],
  });
  expect(compare(input, {
    ...approval, questions: [waiver.id], incompleteness: [resolved.id], defeaters: [question.id],
  })).toStrictEqual({
    validity: 'stale',
    issues: [waiver.id, resolved.id, question.id].map((id) => ({ code: 'traceability_bypass', id })),
  });
});

test('checks question and ledger ownership without including foreign files in hashes', () => {
  const { input, approval } = referencedApproval();
  const q = { ...question, id: 'Q-x', feature: 'FEAT-x' };
  const inc = { ...waiver, id: 'INC-x', feature: 'FEAT-x' };
  const other = {
    ...input,
    questions: [...input.questions, { ...file('qa/questions/Q-x.yaml', JSON.stringify(q)), value: q }],
    incompleteness: [
      ...input.incompleteness,
      { ...file('qa/incompleteness/INC-x.yaml', JSON.stringify(inc)), value: inc },
    ],
  };
  expect(compare(other, approval)).toStrictEqual({ validity: 'valid', issues: [] });
  expect(compare(other, { ...approval, questions: [q.id], incompleteness: [inc.id] })).toStrictEqual({
    validity: 'stale',
    issues: [q.id, inc.id].map((id) => ({ code: 'foreign_reference', id })),
  });
});

test('rejects ambiguous decision targets regardless of snapshot order but matches references exactly', () => {
  const { input, approval } = referencedApproval();
  const foreign = { ...question, id: 'Q-ANSWER', feature: 'FEAT-x' };
  const collision = { ...file('qa/questions/Q-x.yaml', JSON.stringify(foreign)), value: foreign };
  for (const questions of [[...input.questions, collision], [collision, ...input.questions]]) {
    expect(compare({ ...input, questions }, approval)).toStrictEqual({
      validity: 'stale', issues: [{ code: 'duplicate_id', id: question.id }],
    });
  }
  expect(compare(input, { ...approval, questions: [foreign.id] })).toStrictEqual({
    validity: 'stale', issues: [{ code: 'undefined_reference', id: foreign.id }],
  });
});

test('allows historical models to reference retired requirements after the feature is archived', () => {
  const document = { ...raw, requirements: [], retired: { requirements: ['REQ-a'] },
    designModes: [structured, inline, external], structuredModel: {}, exploratoryCharters: { 'SES-in': {} },
    lightBrief: { requirements: ['REQ-a'], reason: '既存', deferredScope: '海外', alternativeVerification: '照合' },
    formalTargets: [{ modelId: 'MODEL-formal', functionId: 'calc', requirements: ['REQ-a'], policy: 'required' }],
    defeaters: [{ id: 'DEF-old', requirements: ['REQ-a'], doubt: '履歴' }] };
  const plan = parsed(parsePlan(document));
  const design = parsed(parseDesign(document));
  for (const gate of ['gate1', 'gate2', 'gate1+2'] as const) {
    expect(evaluateGatePlan({ plan, design, gate, nowMs: now, questions: [], incompleteness: [], charters: [charter] }).issues)
      .toStrictEqual([{ code: 'feature_retired', id: plan.featureId }]);
  }
});

test('only binds the external session owned by the assessed feature', () => {
  const foreign = { ...charter, feature: 'FEAT-other' };
  const fields = { designModes: [external] };
  expect(assess(fields, [{ ...foreign, id: 'SES-other' }, charter])).toStrictEqual([]);
  for (const id of [charter.id, 'SES-OUT']) {
    expect(assess(fields, [{ ...foreign, id }, charter])).toStrictEqual([{ code: 'duplicate_id', id: charter.id }]);
  }
  expect(assess(fields, [foreign])).toStrictEqual([{ code: 'foreign_reference', id: charter.id }]);
  expect(assess(fields, [{ ...foreign, id: 'SES-OUT' }])).toStrictEqual([{ code: 'undefined_reference', id: charter.id }]);
});

test('reports ambiguous foreign session references independently of file order', () => {
  const first = { ...charter, feature: 'FEAT-first' };
  const second = { ...charter, feature: 'FEAT-second', id: 'SES-OUT' };
  const duplicate = [{ code: 'duplicate_id', id: charter.id }];
  for (const charters of [[first, second], [second, first]]) {
    expect(assess({ designModes: [external] }, charters)).toStrictEqual(duplicate);
    expect(assess({ retired: { sessions: [charter.id] } }, charters)).toStrictEqual(duplicate);
    const body = { ...inline, id: charter.id };
    expect(assess({ designModes: [body], exploratoryCharters: { [body.id]: {} } }, charters)).toStrictEqual(duplicate);
    expect(assess({}, charters)).toStrictEqual([]);
  }
});
