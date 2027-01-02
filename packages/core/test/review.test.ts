import type { DecisionAudit, GateKind } from '@veridia/schema';
import { expect, test } from 'vitest';
import type { GateSnapshot } from '../src/gate-decisions.ts';
import { canonicalJson } from '../src/gate-inputs.ts';
import { calculateReview, type ReviewEvidence, type ReviewResult } from '../src/review.ts';
import { approval, downgrade, watched, withFeature } from './gate-approval-fixtures.ts';
import { audit, decision, featureText, file, hash, now, plan, project, question, snapshot, waiver } from './gate-fixtures.ts';

const request = { featureId: plan.featureId, diagnostics: [], gate: 'gate1' } as const;
const none = { validity: 'none', issues: [] };
const requirement = JSON.parse(featureText).requirements[0];
const formal = watched(['src/**'], 'required');
const target = formal.feature.plan.formalTargets![0]!;

function review(snapshot: GateSnapshot, gate: GateKind = 'gate1', summary?: DecisionAudit, evidence?: ReviewEvidence) {
  return calculateReview({ ...request, snapshot, gate }, now, summary, evidence);
}

function issued({ reviewHash, ...visible }: ReviewResult) {
  expect(visible.issues).toStrictEqual([]);
  expect(visible.diagnostics).toStrictEqual([]);
  expect(reviewHash).toBe(hash(canonicalJson(visible)));
  return reviewHash;
}

function source<T>(path: string, value: T) {
  return { ...file(path, JSON.stringify(value)), value };
}

test('binds the plan, project sections, partial sources and warnings to the visible result', () => {
  const plain = (source?: object) => withFeature(snapshot, { requirements: [{ ...requirement, source }] });
  const result = review(plain());
  const { allowedEnvironments: _, ...sections } = project;
  expect(result).toMatchObject({
    ...request, version: 'review-v1', plan: plain().feature.plan, project: sections,
    formalTargets: [], auditRequired: false, proofRequired: false, combinedAllowed: true,
    proof: { status: 'not_required' }, previous: { gate1: none }, previousPlans: [],
    comparison: { inputs: 'none', policies: [] },
  });
  expect(result.project).toStrictEqual(sections);
  expect(result.warnings).toStrictEqual([{ code: 'source_incomplete', id: 'REQ-a' }]);
  const first = issued(result);
  expect(issued(review(plain()))).toBe(first);
  const partial = review(plain({ text: '原文' }));
  expect(partial.plan!.requirements[0]!.source).toStrictEqual({ text: '原文' });
  expect(partial.warnings).toStrictEqual(result.warnings);
  const updated = review(plain({ text: '改訂' }));
  expect(new Set([first, issued(partial), issued(updated), issued(review(snapshot))]).size).toBe(4);
});

test('isolates plan reviews from design and execution even after combined approval', () => {
  const joint = approval(snapshot, 'gate1+2', 1);
  const approved = { ...snapshot, decisions: [joint] };
  const initial = review(approved);
  expect(initial.previous).toStrictEqual({ gate1: { decision: joint, validity: 'unverified', issues: [] } });
  const rejected = { ...joint, outcome: 'rejected' as const };
  expect(review({ ...snapshot, decisions: [rejected] }).previous).toStrictEqual({
    gate1: { decision: rejected, validity: 'invalid', issues: [{ code: 'rejected' }] },
  });
  const changed = withFeature(approved, { retired: { models: ['MODEL-past'] }, designModes: [] });
  const current = review({
    ...changed, project: { ...project, allowedEnvironments: [] }, proof: { status: 'incomplete' },
    watch: { environment: { kind: 'unknown' }, files: 'unavailable' },
    questions: [source('qa/questions/Q-design.yaml', { ...question, scope: 'design' as const })],
  }, 'gate1', undefined, pricing);
  expect(current.previous?.gate1).toStrictEqual({ decision: joint, validity: 'stale', issues: [{ code: 'inputs_changed' }] });
  expect(issued(current)).not.toBe(issued(initial));
  expect({ ...current, previous: initial.previous, reviewHash: initial.reviewHash }).toStrictEqual(initial);
  expect(review({ ...approved, questions: [source('qa/questions/Q-design.yaml', { ...question, scope: 'design' as const })] })).toStrictEqual(initial);
  expect(current.design).toBeUndefined();
  expect(current.evidence).toBeUndefined();
  expect(current.watch).toBeUndefined();
  expect(current.questions).toStrictEqual([]);
  const retired = { requirements: ['REQ-past'] };
  const retained = review(withFeature(changed, { retired: { ...retired, models: ['MODEL-past'] } }));
  expect(retained.plan!.retired).toStrictEqual(retired);
  expect(issued(retained)).not.toBe(issued(initial));
});

test('supports a planned formal target without a design and rejects only missing formal sources', () => {
  const allocation = { formalZ3Mr: true, shiftLeftTarget: 'pbt', systemVerification: ['contract'] };
  const requirements = [{ ...requirement, allocation }, { ...requirement, id: 'REQ-b', source: undefined }];
  const input = withFeature(snapshot, { requirements, formalTargets: [target] });
  const result = review(input);
  expect(result.formalTargets).toStrictEqual([target]);
  expect(result.warnings).toStrictEqual([{ code: 'source_incomplete', id: 'REQ-b' }]);
  issued(result);
  const missing = review(withFeature(input, {
    requirements: [{ ...requirement, allocation, source: { ref: '規約' } }, requirements[1]],
  }));
  expect(missing.issues).toStrictEqual([{ code: 'source_incomplete', id: 'REQ-a' }]);
  expect(missing.warnings).toStrictEqual(result.warnings);
  expect(missing).not.toHaveProperty('reviewHash');
  const critical = review(withFeature(snapshot, { tailoring: 'formal-critical' }));
  expect(critical.issues).toStrictEqual([
    { code: 'formal_target_missing', id: plan.featureId }, { code: 'audit_missing' },
  ]);
  expect(critical).not.toHaveProperty('reviewHash');
  const extra = review(withFeature(formal, { formalTargets: [], requirements: [requirement] }), 'gate1+2');
  expect(extra.issues).toStrictEqual([
    { code: 'formal_scope_mismatch', id: target.modelId }, { code: 'formal_scope_mismatch', id: 'MODEL-order/total' },
  ]);
  expect(extra).not.toHaveProperty('reviewHash');
});

test('retains current answer versions during refusal without mistaking history for the current answer', () => {
  const path = 'qa/questions/Q-answer.yaml';
  const parts = ['answer-v1', question.id, question.answer, question.rationale, question.decidedBy, question.answeredAt];
  const legacy = hash(JSON.stringify([...parts, null]));
  const { answer, rationale, answeredAt, decidedBy } = question;
  const value = {
    ...question, operationId: 'op2', history: [{ answer, rationale, answeredAt, decidedBy, answerHash: legacy }],
  };
  const current = { path, ...value, answerHash: hash(JSON.stringify([...parts, 'op2'])) };
  const open = {
    schemaVersion: 1, feature: plan.featureId, scope: 'design', id: 'Q-round', status: 'open',
    source: 'formal_counterexample', question: '丸め方は？', counterexample: '596円',
  } as const;
  const design = source('qa/questions/Q-round.yaml', open);
  const questions = [source(path, value), design, source('qa/questions/Q-else.yaml', { ...question, id: 'Q-else', feature: 'FEAT-x' })];
  const diagnostics = [{ code: 'project_missing', path: 'qa/project.yaml', pointer: '', line: null, message: '未設定' }] as const;
  const failed = calculateReview({ ...request, snapshot: undefined, diagnostics, questions }, now);
  expect(failed).toStrictEqual({
    ...request, diagnostics, version: 'review-v1', audit: undefined, inputHashes: {}, questions: [current],
    guidance: [], issues: [], warnings: [],
  });
  const missing = calculateReview({ ...request, gate: 'gate2', snapshot: undefined, diagnostics, questions }, now);
  expect(missing.questions).toStrictEqual([current, { path: design.path, ...open }]);
  expect(missing).not.toHaveProperty('reviewHash');
  const readable = calculateReview({ ...request, snapshot: { ...snapshot, questions }, diagnostics }, now);
  expect(readable.questions).toStrictEqual([current]);
  expect(readable.diagnostics).toStrictEqual(diagnostics);
  expect(readable).not.toHaveProperty('reviewHash');
  const old = review({ ...snapshot, questions: [source(path, question)] });
  expect(old.questions).toStrictEqual([{ path, ...question, answerHash: legacy }]);
  expect(issued(old)).not.toBe(issued(review({ ...snapshot, questions })));
  const rejected = review({ ...snapshot, questions }, 'gate1+2');
  expect(rejected.questions).toStrictEqual([current, { path: design.path, ...open }]);
  expect(rejected.issues).toStrictEqual([{ code: 'open_question', id: open.id }]);
  expect(rejected).not.toHaveProperty('reviewHash');
  const foreign = calculateReview({ ...request, featureId: 'FEAT-x', snapshot: { ...snapshot, questions } }, now);
  expect(foreign.issues).toStrictEqual([{ code: 'foreign_reference', id: plan.featureId }]);
  expect(foreign.questions).toStrictEqual([{
    ...question, id: 'Q-else', feature: 'FEAT-x', path: 'qa/questions/Q-else.yaml',
    answerHash: hash(JSON.stringify(['answer-v1', 'Q-else', answer, rationale, decidedBy, answeredAt, null])),
  }]);
  expect(foreign).not.toHaveProperty('reviewHash');
});

test('preserves charters, incompleteness, and previous decision validity at the deadline', () => {
  const charter = { schemaVersion: 1, id: 'SES-test', feature: plan.featureId, requirements: ['REQ-a'], risks: ['RISK-REQ-a'] } as const;
  const session = source('qa/exploratory/test.md', charter);
  const entry = source('qa/incompleteness/INC-waiver.yaml', waiver);
  const input = withFeature({ ...snapshot, incompleteness: [entry], charters: [session] }, {
    designModes: [{ mode: 'exploratory-sbtm', externalCharter: charter.id }],
  });
  const previous = approval(input, 'gate1+2', 1);
  const data = { ...request, gate: 'gate1+2', snapshot: { ...input, decisions: [previous] } } as const;
  const deadline = Date.parse(waiver.revisitAt);
  const fresh = calculateReview(data, deadline - 1);
  expect(fresh.charters).toStrictEqual([{ path: session.path, ...charter }]);
  expect(fresh.incompleteness).toStrictEqual([{ path: entry.path, ...waiver }]);
  expect(fresh.previous!.gate2!.validity).toBe('valid');
  expect(fresh.comparison).toStrictEqual({ inputs: 'match', policies: [{ decisionId: previous.id, changes: [] }] });
  issued(fresh);
  const expired = calculateReview(data, deadline);
  expect(expired.previous!.gate2!.validity).toBe('stale');
  expect(expired.comparison?.inputs).toBe('match');
  expect(expired.issues).toStrictEqual([{ code: 'revisit_at_due', id: waiver.id }]);
  expect(expired).not.toHaveProperty('reviewHash');
});

test('binds the entire audit including independent conclusions even with identical finding counts', () => {
  const result = review(snapshot);
  const old = audit({ ...result.inputHashes });
  const legacy = review(snapshot, 'gate1', old);
  expect(legacy.audit).toStrictEqual(old);
  const full = {
    ...old, independentExpectations: ['595円'], rationale: ['残額を切り捨てる'],
    discrepancies: ['1円の差'], unverified: ['送料を加算する順序'],
  };
  function digest(summary: DecisionAudit) {
    const reviewed = review(snapshot, 'gate1', summary);
    expect(reviewed.audit).toStrictEqual(summary);
    return issued(reviewed);
  }
  const original = digest(full);
  expect(new Set([
    issued(result), issued(legacy), original, digest({ ...full, independentExpectations: ['596円'] }),
    digest({ ...full, rationale: ['根拠は未記載'] }), digest({ ...full, discrepancies: [] }), digest({ ...full, unverified: [] }),
  ]).size).toBe(7);
  expect(digest({ ...full, inputHashes: Object.fromEntries(Object.entries(full.inputHashes).reverse()) })).toBe(original);
  const findings = { ...full, unresolvedFindings: { ...full.unresolvedFindings, P1: 1 } };
  const blocked = review(snapshot, 'gate1', findings);
  expect(blocked.audit).toStrictEqual(findings);
  expect(blocked.issues).toStrictEqual([{ code: 'audit_findings' }]);
  expect(blocked).not.toHaveProperty('reviewHash');
});

test('binds the design gate to the prerequisite decision and current proof identity', () => {
  const pending = review(formal, 'gate2');
  expect(pending.previous).toStrictEqual({ gate1: none, gate2: none });
  expect(pending.issues).toStrictEqual([{ code: 'gate1_required' }]);
  expect(pending).not.toHaveProperty('reviewHash');
  const gate1 = approval(formal, 'gate1', 1);
  const approved = { ...formal, decisions: [gate1] };
  const complete = review(approved, 'gate2');
  expect(complete.prerequisiteDecisionId).toBe(gate1.id);
  expect(complete.previous!.gate1).toStrictEqual({ validity: 'valid', decision: gate1, issues: [] });
  expect(complete.project).toStrictEqual({ schemaVersion: 1, commonAssumptions: project.commonAssumptions });
  expect(complete.design).toStrictEqual(formal.feature.design);
  expect(complete.proof).toStrictEqual(formal.proof);
  expect(complete.proofRequired).toBe(true);
  const current = issued(complete);
  const remade = review({ ...approved, proof: { ...formal.proof, digest: hash('再検算') } }, 'gate2');
  const renewed = review({ ...approved, decisions: [{ ...gate1, decidedBy: '別の承認者' }] }, 'gate2');
  expect(new Set([current, issued(remade), issued(renewed)]).size).toBe(3);
  for (const status of ['disconnected', 'incomplete'] as const) {
    const result = review({ ...approved, proof: status === 'disconnected' ? undefined : { status } }, 'gate2');
    expect(result.proof).toStrictEqual({ status });
    expect(result.issues).toStrictEqual([{ code: 'proof_required' }]);
    expect(result).not.toHaveProperty('reviewHash');
  }
  const stale = review(withFeature(approved, { title: '改訂' }), 'gate2');
  expect(stale.previous!.gate1).toStrictEqual({ validity: 'stale', decision: gate1, issues: [{ code: 'inputs_changed' }] });
  expect(stale.issues).toStrictEqual([{ code: 'gate1_required' }]);
  expect(stale).not.toHaveProperty('reviewHash');
});

test('recomputes the same inputs with drift in the previous watch scope', () => {
  const prior = approval(snapshot, 'gate1+2', 1);
  const narrowed = withFeature({ ...snapshot, decisions: [prior] }, { watchPaths: ['src/a.ts'] });
  const first = review(narrowed, 'gate1+2');
  expect(first.watch).toStrictEqual({
    ok: true, matches: ['src/order.ts'],
    baseline: { method: 'raw', previousPaths: ['src/**'], currentPaths: ['src/a.ts'], digest: expect.stringMatching(/^[a-f0-9]{64}$/) },
  });
  const changed = review({ ...narrowed, watch: { ...narrowed.watch, files: [file('src/order.ts', 'register(1)')] } }, 'gate1+2');
  expect(changed.previous!.gate2!.monitoring).toStrictEqual({ comparison: 'drift', definition: 'reconfirmation_required' });
  expect(changed.inputHashes).toStrictEqual(first.inputHashes);
  expect(issued(changed)).not.toBe(issued(first));
});

test('explains loss of guarantees and does not reconstruct unknown policies from hashes', () => {
  const prior = approval(formal, 'gate1+2', 1);
  const after = { ...target, policy: 'diagnostic' };
  const changed = withFeature({ ...formal, decisions: [prior] }, { formalTargets: [after] });
  const denied = review(changed);
  expect(denied.previousPlans).toStrictEqual([{ id: prior.id, formalTargets: [target], policyReview: undefined }]);
  expect(denied.comparison).toStrictEqual({
    inputs: 'unavailable',
    policies: [{ decisionId: prior.id, changes: [{ before: target, after }] }],
  });
  expect(denied.issues).toStrictEqual([{ code: 'policy_review_required', id: prior.id }]);
  expect(denied).not.toHaveProperty('reviewHash');
  const reviewed = review(withFeature(changed, { policyReview: downgrade }));
  expect(reviewed.plan!.policyReview).toStrictEqual(downgrade);
  issued(reviewed);

  const legacy = decision('gate1', 1);
  const unknown = review({ ...snapshot, decisions: [legacy] });
  expect(unknown.comparison!.policies).toStrictEqual([{ decisionId: legacy.id, changes: 'unavailable' }]);
  expect(unknown.issues).toStrictEqual([{ code: 'policy_review_required', id: legacy.id }]);
  expect(unknown).not.toHaveProperty('reviewHash');
});

test.each([[], ['renamed'], ['discount', 'shipping']].map(to => ({ to })))(
  'requires an explicit policy mapping for removed, renamed or split targets $to', ({ to }) => {
    const prior = approval(formal, 'gate1+2', 1);
    const from = { modelId: target.modelId, functionId: target.functionId };
    const destinations = to.map(functionId => ({ ...from, functionId }));
    const targets = destinations.map(key => ({ ...target, ...key }));
    const changed = withFeature({ ...formal, decisions: [prior] }, {
      formalTargets: targets, ...(!targets.length && { requirements: [requirement] }),
    });
    const rejected = review(changed);
    expect(rejected.comparison!.policies).toStrictEqual([{
      decisionId: prior.id, changes: [{ before: target, after: null }, ...targets.map(after => ({ before: null, after }))],
    }]);
    expect(rejected.issues).toStrictEqual([{ code: 'policy_review_required', id: prior.id }]);
    expect(rejected).not.toHaveProperty('reviewHash');
    const unmapped = review(withFeature(changed, { policyReview: downgrade }));
    expect(unmapped.issues).toStrictEqual([{ code: 'policy_mapping_invalid', id: 'MODEL-order/total' }]);
    expect(unmapped).not.toHaveProperty('reviewHash');
    const policyReview = { ...downgrade, mappings: [{ from, to: destinations }] };
    const accepted = review(withFeature(changed, { policyReview }));
    expect(accepted.plan!.policyReview).toStrictEqual(policyReview);
    issued(accepted);
  },
);

const pricing = {
  links: [
    { kind: 'rule', id: 'RULE-paid', requirements: ['REQ-a'], questions: ['Q-round'], basis: 'interpretation' },
    { kind: 'anchor', id: 'ANC-1', requirements: ['REQ-a'], questions: 'not_recorded', basis: 'explicit' },
    { kind: 'mr', id: 'MR-order', requirements: 'not_recorded', questions: 'not_recorded', basis: 'unverified' },
  ],
  calculations: [{
    functionId: 'total', input: ['101', '5'], expansion: 'floor(101 × (100 − 5) / 100) + 500',
    intermediateValues: [{ expression: '101 × 95 / 100', value: '95.95' }],
    rounding: [{ at: '95.95', target: '割引後の残額', order: '送料の加算前', direction: '切り捨て' }],
    result: '595',
    alternatives: [
      { assumption: '残額を切り上げる', result: '596', difference: '1' },
      { assumption: '割引額を切り捨てる', result: '596', difference: '1' },
    ],
  }],
  assumptions: ['送料は500円'], omissions: ['端数の扱いは原文に未記載'], counterexamples: ['5%引きで送料が増える'],
} as const satisfies ReviewEvidence;

test('shows pricing evidence without choosing the rounding convention or inferring omissions', () => {
  const billing = withFeature(formal, { requirements: [{
    ...requirement, summary: '送料と割引を計算する', allocation: formal.feature.plan.requirements[0]!.allocation,
    source: { ref: '料金表', version: '1', text: '小計5,000円未満の送料は500円' },
  }] });
  const missing = review(billing, 'gate1+2');
  expect(missing.evidence).toStrictEqual({
    links: 'not_recorded', calculations: 'unverified', assumptions: 'not_recorded', counterexamples: 'unverified', omissions: 'unverified',
  });
  const provided = review(billing, 'gate1+2', undefined, pricing);
  expect(provided.evidence).toStrictEqual(pricing);
  const altered = review(billing, 'gate1+2', undefined, { ...pricing, omissions: [] });
  expect(new Set([issued(missing), issued(provided), issued(altered)]).size).toBe(3);
});

test('presents only explicit links and prompts independently below two anchors or three relations', () => {
  const [rule, anchor, mr] = pricing.links;
  const linkedRule = { ...rule, function: { id: 'total', requirements: ['REQ-a'] } };
  const functions = { total: { requirements: ['REQ-a'], rules: [rule, null, {}] } };
  const once = [{ id: anchor.id, basis: anchor.basis, requirements: anchor.requirements }];
  const twice = [...once, { id: 'ANC-2', questions: ['Q-round', 4], requirements: 5 }];
  const relations = [{ id: mr.id }, { id: 'MR-2' }];
  const complete = [...relations, { id: 'MR-3' }];
  const lowAnchor = 'few_anchors';
  const lowMr = 'few_mrs';
  function assess(anchors: unknown, metamorphicRelations: unknown) {
    const data = withFeature(formal, { formalModel: { functions, anchors, metamorphicRelations, assumptions: pricing.assumptions } });
    const result = review(data, 'gate1+2');
    issued(result);
    return result;
  }
  const sparse = assess(once, relations);
  expect(sparse.guidance).toStrictEqual([lowAnchor, lowMr]);
  expect(sparse.evidence!.assumptions).toStrictEqual(pricing.assumptions);
  expect(sparse.evidence!.links).toStrictEqual([linkedRule, anchor, mr, { ...mr, id: 'MR-2' }]);
  const enoughAnchors = assess(twice, relations);
  expect(enoughAnchors.evidence!.links).toStrictEqual([
    linkedRule, anchor, { kind: 'anchor', id: 'ANC-2', basis: 'unverified', requirements: 'unverified', questions: 'unverified' },
    mr, { ...mr, id: 'MR-2' },
  ]);
  expect(enoughAnchors.guidance).toStrictEqual([lowMr]);
  expect(assess(once, complete).guidance).toStrictEqual([lowAnchor]);
  expect(assess(twice, complete).guidance).toStrictEqual([]);
  expect(review(snapshot, 'gate1+2').guidance).toStrictEqual([]);
  expect(review(formal, 'gate1+2').guidance).toStrictEqual([lowAnchor, lowMr]);
  const absent = review(withFeature(formal, { formalModel: undefined }), 'gate1+2');
  expect(absent.guidance).toStrictEqual([lowAnchor, lowMr]);
  expect(absent.issues).toStrictEqual([
    { code: 'design_model_missing', id: target.modelId }, { code: 'formal_scope_mismatch', id: 'MODEL-order/total' },
  ]);
  const invalid = review(withFeature(formal, { formalModel: { functions: { total: null } } }), 'gate1+2');
  expect(invalid.issues).toStrictEqual([{ code: 'formal_scope_mismatch', id: 'MODEL-order/total' }]);
  expect(invalid.evidence!.links).toBe('not_recorded');
  expect(invalid).not.toHaveProperty('reviewHash');
});

test('compares the selected gate with its own decision and reports unchanged policies', () => {
  const approved = approval(formal, 'gate1', 1);
  const input = { ...formal, decisions: [approved] };
  const result = review(input, 'gate1');
  expect(result.comparison).toStrictEqual({
    inputs: 'match', policies: [{ decisionId: approved.id, changes: [] }],
  });
  expect(review(input, 'gate2').comparison!.inputs).toBe('none');
  const retired = { models: ['MODEL-past'] };
  const design = review(withFeature(snapshot, { retired }), 'gate1+2');
  expect(design.plan!.retired).toStrictEqual(retired);
  issued(design);
});

test('invalidates the previous plan when only the quoted source text changes', () => {
  const gate1 = approval(snapshot, 'gate1', 1);
  const approved = { ...snapshot, decisions: [gate1] };
  const original = review(approved);
  expect(original.previous?.gate1.validity).toBe('valid');
  const changed = withFeature(approved, {
    requirements: [{ ...requirement, source: { ...requirement.source, text: '会員のみ商品を注文できる' } }],
  });
  const next = review(changed);
  expect(next.previous?.gate1).toStrictEqual({ validity: 'stale', decision: gate1, issues: [{ code: 'inputs_changed' }] });
  expect(next.comparison?.inputs).toBe('unavailable');
  expect(issued(next)).not.toBe(issued(original));
});

test('shows function-level traceability for scoped rules and anchors without inventing a direct source', () => {
  const origin = { id: 'total', requirements: ['REQ-a'] };
  const model = {
    functions: { total: { requirements: origin.requirements, rules: [{ id: 'RULE-total' }, { id: 1 }] } },
    anchors: [{ id: 'ANC-1', function: 'total' }, {}],
    metamorphicRelations: [{ id: 'MR-1', requirements: ['REQ-a'] }, { id: false }],
  };
  const result = review(withFeature(formal, { formalModel: model }), 'gate1+2');
  const absent = { basis: 'unverified', questions: 'not_recorded', requirements: 'not_recorded' };
  expect(result.evidence?.links).toStrictEqual([
    { ...absent, kind: 'rule', id: 'RULE-total', function: origin },
    { ...absent, kind: 'anchor', id: 'ANC-1', function: origin },
    { ...absent, kind: 'mr', id: 'MR-1', requirements: ['REQ-a'] },
  ]);
});

test('counts only identifiable anchors and relations for non-blocking guidance', () => {
  const model = {
    functions: { total: { requirements: ['REQ-a'] } },
    anchors: [{ id: 'ANC-1' }, {}, { id: '' }, { id: 'ANC-1' }],
    metamorphicRelations: [{ id: 'MR-1' }, { id: 'MR-2' }, {}, { id: ' ' }, { id: 'MR-2' }],
  };
  const sparse = review(withFeature(formal, { formalModel: model }), 'gate1+2');
  expect(sparse.guidance).toStrictEqual([
    'few_anchors',
    'few_mrs',
  ]);
  issued(sparse);
});

test('shows confirmed combined input changes and conflicts during a plan review', () => {
  const joint = approval(snapshot, 'gate1+2', 1);
  const approved = { ...snapshot, decisions: [joint] };
  for (const changed of [
    withFeature(approved, { title: '新しい計画' }),
    { ...approved, project: { ...project, commonAssumptions: ['新しい前提'] } },
    { ...approved, questions: [source('qa/questions/Q-answer.yaml', question)] },
  ]) {
    expect(review(changed).previous?.gate1).toMatchObject({
      validity: 'stale', issues: [{ code: 'inputs_changed' }], decision: joint,
    });
  }
  const conflict = review({ ...approved, decisions: [joint, { ...joint, id: 'GATE12-other' }] });
  expect(conflict.previous?.gate1).toStrictEqual({ validity: 'invalid', issues: [{ code: 'decision_conflict' }] });
  expect(conflict.comparison?.inputs).toBe('conflict');
});

test('converts legacy Japanese link labels to stable machine codes', () => {
  const model = { functions: { total: { rules: [
    { id: 'RULE-A', basis: '明記' }, { id: 'RULE-B', basis: '解釈' }, { id: 'RULE-C', basis: '不明' },
  ] } } };
  const result = review(withFeature(formal, { formalModel: model }), 'gate1+2');
  expect(result.evidence?.links).toMatchObject([{ basis: 'explicit' }, { basis: 'interpretation' }, { basis: 'unverified' }]);
});

test('only shows the issues confirmed for the same plan item from a combined decision', () => {
  const joint = approval(snapshot, 'gate1+2', 1);
  const open = {
    schemaVersion: 1, feature: plan.featureId, source: 'undefined_spec', question: '条件は？', status: 'open',
  } as const;
  const questions = [
    source('qa/questions/Q-plan.yaml', { ...open, id: 'Q-plan', scope: 'plan' as const }),
    source('qa/questions/Q-design.yaml', { ...open, id: 'Q-design', scope: 'design' as const }),
  ];
  const result = review({ ...snapshot, decisions: [joint], questions });
  expect(result.previous?.gate1).toStrictEqual({
    validity: 'stale', decision: joint, issues: [{ code: 'open_question', id: 'Q-plan' }, { code: 'inputs_changed' }],
  });
  const changed = withFeature({ ...snapshot, decisions: [joint] }, { tailoring: 'formal-critical' });
  const previous = review(changed).previous?.gate1;
  expect(previous?.issues).toContainEqual({ code: 'audit_missing' });
  expect(previous?.issues).not.toContainEqual(expect.objectContaining({ code: 'combined_not_allowed' }));
});

test('retains a confirmed policy mismatch even without checking the design', () => {
  const joint = approval(formal, 'gate1+2', 1);
  const changed = withFeature({ ...formal, decisions: [joint] }, { formalTargets: [{ ...target, policy: 'diagnostic' }] });
  expect(review(changed).previous?.gate1.issues).toContainEqual({ code: 'policy_snapshot_mismatch' });
});

test('does not infer a proof failure from a missing plan audit on a combined approval', () => {
  const joint = approval(formal, 'gate1+2', 1);
  const changed = withFeature({ ...formal, proof: undefined, decisions: [joint] }, { tailoring: 'formal-critical' });
  const result = review(changed);
  expect(result.issues).toStrictEqual([{ code: 'audit_missing' }]);
  expect(result.previous?.gate1).toStrictEqual({
    validity: 'stale', decision: joint, issues: [{ code: 'audit_missing' }, { code: 'inputs_changed' }],
  });
});
