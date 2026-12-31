import { expect, test } from 'vitest';
import {
  parseDecision, parseDesign, parsePlan, type DecisionRecord, type Parsed,
} from '@veridia/schema';
import {
  evaluateGateCandidate, evaluateGateDecisions, reviewGate, type GateSnapshot,
} from '../src/index.ts';
import { audit, decision, file, hash, now, snapshot } from './gate-fixtures.ts';

function value<T>(parsed: Parsed<T>) {
  if (!parsed.ok) expect.fail(JSON.stringify(parsed.problems));
  return parsed.value;
}

const target = {
  functionId: 'total', modelId: 'MODEL-order', policy: 'required', requirements: ['REQ-a'],
} as const;
const weaker = { ...target, policy: 'diagnostic' } as const;
const review = {
  alternativeVerification: '受入例を追加', lostGuarantee: '一意性',
  mappings: [], previousDecisionId: 'GATE1-1', reason: '入力範囲の変更',
};

// キーを正規化順に書き、判定関数を経由せずに期待する計画ハッシュを組み立てる。
function stage(
  index: number,
  targets: readonly (typeof target | typeof weaker)[],
  policyReview?: DecisionRecord['policyReview'],
) {
  const raw = {
    featureId: 'FEAT-order', formalTargets: targets, policyReview,
    requirements: [{
      allocation: { formalZ3Mr: true, shiftLeftTarget: 'pbt', systemVerification: ['contract'] },
      id: 'REQ-a', risk: { impact: 1, probability: 1 },
      source: { ref: '規約', text: '注文', version: '1' }, summary: '受付',
    }],
    schemaVersion: 1, tailoring: 'light-brief', title: '注文', watchPaths: ['src/**'],
  };
  const text = JSON.stringify(raw);
  const data = JSON.parse(text);
  const feature = {
    ...file('qa/features/order.yaml', text), plan: value(parsePlan(data)), design: value(parseDesign(data)),
  };
  const record = value(parseDecision({
    ...decision('gate1', index), formalTargets: targets, ...(policyReview && { policyReview }),
    inputHashes: {
      'qa/features/order.yaml#plan': hash(text),
      'qa/project.yaml#schemaVersion': hash('1'),
      'qa/project.yaml#commonAssumptions': hash('["日本国内"]'),
      'qa/project.yaml#valueProfile': hash('{"impact":{"1":"軽微","2":"小","3":"中","4":"大","5":"重大"}}'),
      'qa/project.yaml#exitCriteria': hash('[{"due":"2026-06-01","id":"EXIT-a","metric":"件","operator":"==","statement":"誤請求なし","target":0}]'),
    },
  }));
  return { feature, record };
}

const first = stage(1, [target]);
const invalid = stage(2, [weaker]);
const required = { code: 'policy_review_required', id: first.record.id };

function check(
  { feature, record }: ReturnType<typeof stage>, history: DecisionRecord[],
  issues: readonly { code: string; id?: string }[],
) {
  const input = { ...snapshot, feature, decisions: history };
  expect(reviewGate(input, now, 'gate1').issues).toStrictEqual(issues);
  const expected = { validity: issues.length ? 'stale' : 'valid', decision: record, issues };
  expect(evaluateGateCandidate(input, now, record)).toStrictEqual(expected);
  const saved = evaluateGateDecisions({ ...input, decisions: [record, ...history] }, now);
  expect(saved.gate1).toStrictEqual(expected);
}

test('never promotes an unauthorized downgrade to the policy baseline on a retry', () => {
  check(first, [], []);
  check(invalid, [first.record], [required]);
  const retry = stage(3, [weaker]);
  check(retry, [first.record, invalid.record], [required]);
  const denied = { ...invalid.record, outcome: 'rejected' as const };
  check(retry, [denied, first.record], [required]);
});

test('replays the rationale of a transition independently of the current plan', () => {
  const approved = stage(3, [weaker], review);
  check(approved, [first.record, invalid.record], []);
  check(approved, [], [{ code: 'undefined_reference', id: first.record.id }]);
  check(approved, [{ ...first.record, feature: 'FEAT-another' }], [
    { code: 'undefined_reference', id: first.record.id },
  ]);
  check(approved, [first.record], []);
  check(stage(4, [weaker]), [approved.record, first.record], []);
  const input = { ...snapshot, feature: approved.feature, decisions: [first.record] };
  for (const policyReview of [undefined, { ...review, reason: '別の根拠' }]) {
    const edited = { ...approved.record, policyReview };
    expect(evaluateGateCandidate(input, now, edited).issues).toStrictEqual([{ code: 'policy_snapshot_mismatch' }]);
  }
});

test('requires every affected simultaneous decision including unknown policy snapshots', () => {
  const old = { ...first.record, id: 'GATE1-legacy', formalTargets: undefined };
  const other = { ...first.record, id: 'GATE1-second', formalTargets: [{ ...target, functionId: 'tax' }] };
  for (const peer of [old, other]) {
    const feature = stage(3, [weaker], review).feature;
    const input = { ...snapshot, feature, decisions: [peer, first.record] };
    const targets = [weaker, { ...weaker, functionId: 'tax' }];
    const plan = { ...feature.plan, formalTargets: targets };
    const assess = (additionalDecisionIds?: string[]) => reviewGate({
      ...input, feature: { ...feature, plan: { ...plan, policyReview: { ...review, additionalDecisionIds } } },
    }, now, 'gate1').issues;
    expect(assess()).toStrictEqual([{ code: 'policy_review_required', id: peer.id }]);
    expect(assess([peer.id])).toStrictEqual([]);
    expect(assess([peer.id, 'GATE1-missing'])).toStrictEqual([{ code: 'undefined_reference', id: 'GATE1-missing' }]);
  }
});

test('validates clocks even for empty inputs and checks raw audit evidence at every boundary', () => {
  for (const time of [NaN, 0.1, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => evaluateGateDecisions(snapshot, time)).toThrow(RangeError);
    expect(() => evaluateGateCandidate(snapshot, time, first.record)).toThrow(RangeError);
    expect(() => reviewGate(snapshot, time, 'gate1')).toThrow(RangeError);
  }
  const input: GateSnapshot = { ...snapshot, feature: first.feature };
  for (const patch of [{ iterationCount: 0 }, { extra: true }]) {
    const malformed = { ...audit(first.record.inputHashes), ...patch };
    const candidate = { ...first.record, audit: malformed };
    const expected = [{ code: 'audit_invalid' }];
    expect(reviewGate(input, now, 'gate1', malformed).issues).toStrictEqual(expected);
    expect(evaluateGateCandidate(input, now, candidate).issues).toStrictEqual(expected);
    expect(evaluateGateDecisions({ ...input, decisions: [candidate] }, now).gate1.issues).toStrictEqual(expected);
  }
});

test('retains required obligations across an unknown snapshot and a same-time rejected transition', () => {
  const accepted = stage(2, [weaker], review);
  const denied = { ...decision('gate1', 2), outcome: 'rejected' as const };
  const retry = stage(3, [weaker]);
  check(retry, [first.record, accepted.record, denied], [required]);
  const missing = { ...decision('gate1', 2), formalTargets: undefined };
  const legacy = { code: 'policy_review_required', id: missing.id };
  check(retry, [first.record, missing], [required, legacy]);
  check(accepted, [first.record], []);
  check(retry, [accepted.record], [legacy]);
  check(retry, [first.record, accepted.record], []);
});

test('guards the API clock before resolving the feature or its prerequisites', () => {
  const foreign = { ...first.record, feature: 'FEAT-x' };
  expect(() => evaluateGateCandidate(snapshot, NaN, foreign)).toThrow(/基準時刻/);
});

test('a prerequisite without an identifier never produces an undefined diagnostic ID', () => {
  const orphan = decision('gate2', 7);
  const issues = evaluateGateCandidate(snapshot, now, orphan).issues;
  expect(issues).toStrictEqual([
    { code: 'inputs_changed' }, { code: 'baseline_changed' }, { code: 'prerequisite_changed' },
  ]);
});

test('rejects transitions contradicted by the plan even if other input hashes changed', () => {
  const forged = { ...invalid.record, policyReview: review };
  const retry = stage(3, [weaker]);
  check(retry, [first.record, forged], [required]);
  check(retry, [first.record, {
    ...forged, inputHashes: { ...forged.inputHashes, 'qa/questions/Q-removed.yaml': hash('回答') },
  }], [required]);
});

test('never relaxes guarantees after an inconsistent audit, proof or reference', () => {
  const approved = stage(2, [weaker], review);
  const record = approved.record;
  const clean = audit(record.inputHashes);
  const retry = stage(3, [weaker]);
  for (const patch of [
    { audit: { ...clean, iterationCount: 0 } },
    { audit: audit(first.record.inputHashes) },
    { audit: { ...clean, unresolvedFindings: { P0: 1, P1: 0, minor: 0 } } },
    { audit: { ...clean, unresolvedFindings: { P0: 0, P1: 1, minor: 0 } } },
    { proof: { status: 'incomplete' } }, { proof: { status: 'disconnected' } },
    { proof: { status: 'valid', digest: hash('想定外') } },
    { questions: ['Q-orphan'] },
  ] as const) {
    check(retry, [first.record, { ...record, ...patch }], [required]);
  }
  check(retry, [first.record, { ...record, audit: clean }], []);
});

test('requires a fresh assessment after losing the middle plan, until the record is restored', () => {
  const earlier = stage(0, [weaker]).record;
  const approved = stage(2, [weaker], review).record;
  const retry = stage(3, [weaker]);
  check(retry, [approved, earlier], [{ code: 'policy_review_required', id: approved.id }]);
  check(retry, [approved, earlier, first.record], []);
});

test('rejects case-insensitive decision collisions including self-reference and foreign identities', () => {
  const duplicate = { ...first.record, id: 'GATE1-New' };
  const proposal = stage(2, [weaker], { ...review, previousDecisionId: duplicate.id });
  for (const id of ['GATE1-New', 'GATE1-new']) {
    const item = { ...proposal.record, id };
    const issue = { code: 'duplicate_id', id };
    const prior = { ...snapshot, feature: proposal.feature, decisions: [duplicate] };
    expect(evaluateGateCandidate(prior, now, item).issues).toContainEqual(issue);
    const saved = evaluateGateDecisions({ ...prior, decisions: [item, duplicate] }, now);
    expect(saved.gate1.validity).toBe('stale');
    expect(saved.gate1.issues).toContainEqual(issue);
  }
  const foreign = { ...duplicate, feature: 'FEAT-foreign' };
  const input = { ...snapshot, feature: first.feature, decisions: [foreign] };
  expect(evaluateGateCandidate(input, now, { ...first.record, id: 'GATE1-new' }).issues)
    .toStrictEqual([{ code: 'duplicate_id', id: 'GATE1-new' }]);
  expect(evaluateGateCandidate(input, now, first.record).validity).toBe('valid');
});

test('uses one validated copy for the findings and the evidence returned to the caller', () => {
  const input = { ...snapshot, feature: first.feature };
  function changing() {
    let count = 1;
    return {
      ...audit(first.record.inputHashes),
      unresolvedFindings: { get P0() { return count--; }, P1: 0, minor: 0 },
    };
  }
  const report = reviewGate(input, now, 'gate1', changing());
  const findings = [{ code: 'audit_findings' }];
  expect(report.issues).toStrictEqual(findings);
  expect(report.audit?.unresolvedFindings.P0).toBe(1);
  const candidate = { ...first.record, audit: changing() };
  expect(evaluateGateCandidate(input, now, candidate).issues).toStrictEqual(findings);
  expect(evaluateGateDecisions({ ...input, decisions: [{ ...candidate, audit: changing() }] }, now).gate1.issues)
    .toStrictEqual(findings);
  expect(reviewGate(input, now, 'gate1', { ...changing(), iterationCount: 0 }).audit).toBeUndefined();
});
