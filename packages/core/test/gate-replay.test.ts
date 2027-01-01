import { expect, test } from 'vitest';
import { parseDecision, type DecisionRecord, type WatchBaseline } from '@veridia/schema';
import { evaluateGateCandidate, evaluateGateDecisions, evaluateGatePlan, reviewGate, type GateSnapshot } from '../src/index.ts';
import { allFiles, approval, both, downgrade, reviewedPaths, watched, withFeature } from './gate-approval-fixtures.ts';
import { decision, file, hash, now, plan, question, snapshot, waiver } from './gate-fixtures.ts';

function source<T>(path: string, value: T) {
  return { ...file(path, JSON.stringify(value)), value };
}

function parsed(record: DecisionRecord) {
  const result = parseDecision(record);
  if (!result.ok) expect.fail(JSON.stringify(result.problems));
  return result.value;
}

function charter(id: string, requirements = ['REQ-a'], feature = plan.featureId) {
  return source('qa/exploratory/' + id + '.md', {
    schemaVersion: 1, id, feature, requirements, risks: requirements.map(req => 'RISK-' + req),
  } as const);
}

const first = approval(watched(['src/**'], 'required'), 'gate1+2', 1);
const narrowed = { ...watched(['src/a.ts'], 'diagnostic', downgrade), decisions: [first] };
const declared = withFeature(narrowed, {
  designModes: [...narrowed.feature.design.designModes!, { mode: 'exploratory-sbtm', externalCharter: 'SES-out' }],
});
const second = approval(narrowed, 'gate1+2', 2);
const required = [{ code: 'policy_review_required', id: first.id }];

test('keeps the lost plan obligation until the design prerequisite is restored', () => {
  const wide = watched(['src/**'], 'required');
  const plan = approval(wide, 'gate1', 1);
  const design = approval({ ...wide, decisions: [plan] }, 'gate2', 2);
  const missing = { code: 'undefined_reference', id: plan.id };
  const obligation = { code: 'policy_review_required', id: plan.id };
  const broken = { ...watched(['src/a.ts'], 'diagnostic'), decisions: [design] };
  const orphan = evaluateGateDecisions({ ...wide, decisions: [design] }, now);
  expect(orphan.gate2.validity).toBe('stale');
  expect(orphan.gate2.issues).toStrictEqual([missing, { code: 'prerequisite_changed' }]);
  const restored = evaluateGateDecisions({ ...wide, decisions: [design, plan] }, now);
  expect(restored.gate1.validity).toBe('valid');
  expect(restored.gate2.validity).toBe('valid');
  const reviewed = withFeature(broken, { policyReview: { ...downgrade, previousDecisionId: plan.id } });
  for (const gate of ['gate1', 'gate1+2'] as const) {
    expect(evaluateGatePlan({ ...broken, gate, nowMs: now }).issues).toStrictEqual([obligation]);
    expect(reviewGate(broken, now, gate).issues).toStrictEqual([obligation]);
    const attempt = approval(broken, gate, 3);
    const result = both(broken, attempt);
    expect(result.validity).toBe('stale');
    expect(result.issues).toStrictEqual([obligation]);
    const next = { ...broken, decisions: [attempt, design] };
    expect(reviewGate(next, now, 'gate1').issues).toStrictEqual([obligation]);
    expect(reviewedPaths(next).matches).toStrictEqual(allFiles);
    const files = next.watch.files.map(f => f.path === 'src/b.ts' ? edited(f) : f);
    const retry = approval(next, 'gate1+2', 4);
    expect(both({ ...next, watch: { ...next.watch, files } }, retry).monitoring)
      .toStrictEqual({ comparison: 'drift', definition: 'unchanged' });
    expect(reviewGate(reviewed, now, gate).issues).toStrictEqual([missing, obligation]);
    const repaired = { ...reviewed, decisions: [design, plan] };
    expect(reviewGate(repaired, now, gate).issues).toStrictEqual([]);
    expect(both(repaired, approval(repaired, gate, 3)).validity).toBe('valid');
  }
});

test('does not revive a matching older plan or use it to approve a new design after a gap', () => {
  const current = watched(['src/a.ts'], 'diagnostic');
  const old = approval(current, 'gate1', 0);
  const wide = { ...watched(['src/**'], 'required'), decisions: [old] };
  const plan = approval(wide, 'gate1', 1);
  const design = approval({ ...wide, decisions: [old, plan] }, 'gate2', 2);
  const obligation = { code: 'policy_review_required', id: plan.id };
  for (const decisions of [[old, design], [design, old]]) {
    const input = { ...current, decisions };
    expect(evaluateGateDecisions(input, now).gate1)
      .toStrictEqual({ validity: 'stale', decision: old, issues: [obligation] });
    const review = reviewGate(input, now, 'gate2');
    expect(review.prerequisiteDecisionId).toBeUndefined();
    expect(review.issues).toStrictEqual([{ code: 'gate1_required' }]);
    const retry = parsed({ ...decision('gate2', 3), inputHashes: review.inputHashes, proof: review.proof,
      prerequisiteDecisionId: old.id, baseline: reviewedPaths(input, 'gate2').baseline });
    expect(both(input, retry).issues).toStrictEqual([{ code: 'prerequisite_changed' }]);
    const saved = { ...input, decisions: [...decisions, retry] };
    expect(reviewedPaths(saved).matches).toStrictEqual(allFiles);
    expect(reviewGate(saved, now, 'gate1').issues).toStrictEqual([obligation]);
    const cited = withFeature(saved, { policyReview: { ...downgrade, previousDecisionId: old.id } });
    expect(reviewGate(cited, now, 'gate1').issues).toStrictEqual([obligation]);
  }
  for (const other of [parsed({ ...design, outcome: 'rejected' }), parsed({ ...design, feature: 'FEAT-other' })]) {
    const input = { ...current, decisions: [other, old] };
    expect(reviewGate(input, now, 'gate2').prerequisiteDecisionId).toBe(old.id);
    expect(reviewGate(input, now, 'gate1').issues).toStrictEqual([]);
  }
});

test('only an approval of the same feature at or before design approval can restore its prerequisite', () => {
  const plan = approval(snapshot, 'gate1', 1);
  const design = approval({ ...snapshot, decisions: [plan] }, 'gate2', 2);
  const broken = { ...snapshot, decisions: [design] };
  const issues = [{ code: 'policy_review_required', id: plan.id }];
  const future = parsed({ ...plan, decidedAt: '2026-03-01T00:00:00.0020001Z' });
  expect(both(broken, future)).toStrictEqual({ validity: 'stale', decision: future, issues });
  for (const substitute of [
    future, parsed({ ...plan, feature: 'FEAT-other' }), parsed({ ...plan, outcome: 'rejected' }),
    parsed({ ...plan, id: 'GATE1-other' }),
  ]) {
    const input = { ...snapshot, decisions: [design, substitute] };
    expect(reviewGate(input, now, 'gate1').issues).toStrictEqual(issues);
    expect(both(input, approval(input, 'gate1+2', 4)).issues).toStrictEqual(issues);
  }
  const simultaneous = parsed({ ...plan, decidedAt: '2026-03-01T09:00:00.0020+09:00' });
  expect(both(broken, simultaneous).validity).toBe('valid');
  const restored = { ...snapshot, decisions: [design, simultaneous] };
  expect(evaluateGateDecisions(restored, now).gate2.validity).toBe('valid');
  expect(reviewGate(restored, now, 'gate1').issues).toStrictEqual([]);
});

test('keeps every missing prerequisite across design conflicts and a later rejection', () => {
  const plan = approval(snapshot, 'gate1', 1);
  const design = approval({ ...snapshot, decisions: [plan] }, 'gate2', 2);
  const peer = parsed({ ...design, id: 'GATE2-peer', prerequisiteDecisionId: 'GATE1-peer' });
  const repeated = parsed({ ...design, id: 'GATE2-repeated' });
  const denied = parsed({ ...decision('gate2', 4), outcome: 'rejected', prerequisiteDecisionId: 'GATE1-rejected' });
  const issues = [plan.id, peer.prerequisiteDecisionId].map(id => ({ code: 'policy_review_required', id }));
  for (const decisions of [[design, peer, repeated, denied], [denied, repeated, peer, design]]) {
    const input = { ...snapshot, decisions };
    expect(reviewGate(input, now, 'gate1').issues).toStrictEqual(issues);
    expect(both(input, approval(input, 'gate1', 2)).issues).toStrictEqual(issues);
    expect(reviewGate({ ...input, decisions: [...decisions, plan] }, now, 'gate1').issues).toStrictEqual(issues.slice(1));
  }
});

test('reports a missing plan once even if a later use of its ID would also require review', () => {
  const wide = watched(['src/**'], 'required');
  const plan = approval(wide, 'gate1', 1);
  const design = approval({ ...wide, decisions: [plan] }, 'gate2', 2);
  const future = parsed({ ...plan, decidedAt: decision('gate1', 3).decidedAt });
  const input = { ...watched(['src/a.ts'], 'diagnostic'), decisions: [future, design] };
  const issues = [{ code: 'policy_review_required', id: plan.id }];
  expect(reviewGate(input, now, 'gate1').issues).toStrictEqual(issues);
  expect(both(input, approval(input, 'gate1', 4)).issues).toStrictEqual(issues);
  const cited = withFeature(input, { policyReview: { ...downgrade, previousDecisionId: future.id } });
  expect(reviewGate(cited, now, 'gate1').issues).toStrictEqual(issues);
});

function references(scope: 'plan' | 'design') {
  const items = ['a', 'b', 'c'];
  return {
    questions: items.map(id => source('qa/questions/Q-' + id + '.yaml', { ...question, scope, id: 'Q-' + id })),
    incompleteness: items.map(id => source('qa/incompleteness/INC-' + id + '.yaml', { ...waiver, scope, id: 'INC-' + id })),
  };
}

function edited<T extends { bytes: Uint8Array }>(item: T) {
  return { ...item, bytes: Buffer.concat([item.bytes, Buffer.from(' ')]) };
}

test.each(['questions', 'incompleteness'] as const)('counts recovered %s together with explicit references', kind => {
  const files = references('design')[kind];
  const [a, b, c] = files.map(item => item.value.id);
  const input = { ...narrowed, [kind]: files.slice(0, 2) };
  const signed = approval(input, 'gate1+2', 2);
  const impossible = parsed({ ...signed, [kind]: [b, c] });
  for (const remaining of [files, [files[0], edited(files[1]!), files[2]]]) {
    const current = { ...input, [kind]: remaining };
    expect(reviewedPaths(retry(current, impossible, required)).matches).toStrictEqual(allFiles);
    const possible = parsed({ ...signed, [kind]: [a, b] });
    expect(reviewedPaths(retry(current, possible, [])).matches).toStrictEqual(['src/a.ts']);
  }
  const unknown = { ...input, [kind]: files.map(edited) };
  expect(reviewedPaths(retry(unknown, impossible, [])).matches).toStrictEqual(['src/a.ts']);
  const duplicate = { ...input, [kind]: [files[0], { ...edited(files[0]!), path: files[1]!.path }] };
  const repeated = approval(duplicate, 'gate1+2', 2);
  expect(reviewedPaths(retry(duplicate, repeated, required)).matches).toStrictEqual(allFiles);
});

test.each(['questions', 'incompleteness'] as const)('carries prerequisite %s into the design input set', kind => {
  const files = references('design')[kind];
  const [a, b] = files.map(item => item.value.id);
  const broad = approval(watched(['src/**']), 'gate1+2', 1);
  const input = { ...watched(['src/a.ts']), decisions: [broad], [kind]: files.slice(0, 2) };
  const plan = parsed({ ...approval(input, 'gate1', 2), [kind]: [a] });
  expect(both(input, plan).validity).toBe('valid');
  const planned = { ...input, decisions: [broad, plan] };
  const design = approval(planned, 'gate2', 3);
  for (const remaining of [[], [files[1]]]) {
    const inputHashes = reviewGate({ ...planned, [kind]: remaining }, now, 'gate2').inputHashes;
    const incomplete = parsed({ ...design, inputHashes });
    expect(both(planned, incomplete).issues).toStrictEqual([{ code: 'inputs_changed' }]);
    const next = { ...planned, decisions: [broad, plan, incomplete] };
    expect(reviewedPaths(next, 'gate2').matches).toStrictEqual(allFiles);
    const candidate = approval(next, 'gate2', 4);
    const changed = { ...next, watch: { ...next.watch, files: next.watch.files.map(f => f.path === 'src/b.ts' ? edited(f) : f) } };
    expect(both(changed, candidate).monitoring).toStrictEqual({ comparison: 'drift', definition: 'unchanged' });
  }
  const paths = (ids: string[]) => reviewedPaths({
    ...planned, [kind]: files.map(edited), decisions: [broad, plan, parsed({ ...design, [kind]: ids })],
  }, 'gate2').matches;
  expect(paths([a!, b!])).toStrictEqual(['src/a.ts']);
  expect(paths([b!, files[2]!.value.id])).toStrictEqual(allFiles);
});

test('checks a prerequisite defeater against recovered design entries after a feature edit', () => {
  const defs = { defeaters: [{ id: 'DEF-a', requirements: ['REQ-a'], doubt: '取消' }] };
  const broad = approval(withFeature(watched(['src/**']), defs), 'gate1+2', 1);
  for (const id of ['DEF-A', 'DEF-a']) {
    const entry = source('qa/incompleteness/INC-1.yaml', { ...waiver, scope: 'design', defeaters: [id] } as const);
    const input = { ...withFeature(watched(['src/a.ts']), defs), decisions: [broad], incompleteness: [entry] };
    const plan = parsed({ ...approval(input, 'gate1', 2), defeaters: ['DEF-a'] });
    const planned = { ...input, decisions: [broad, plan] };
    const design = approval(planned, 'gate2', 3);
    const mismatch = id === 'DEF-A';
    expect(both(planned, design).issues).toStrictEqual(mismatch ? [{ code: 'undefined_reference', id }] : []);
    for (const feature of [planned.feature, edited(planned.feature)]) {
      const next = { ...planned, feature, decisions: [broad, plan, design] };
      expect(reviewedPaths(next, 'gate2').matches).toStrictEqual(mismatch ? allFiles : ['src/a.ts']);
    }
  }
});

test.each(['questions', 'incompleteness'] as const)('reports conflicting %s spellings independently of order', kind => {
  const files = references('plan')[kind];
  const a = files[0]!;
  const id = a.value.id.toUpperCase();
  const alias = source(files[1]!.path, { ...a.value, id });
  const expected = [{ code: 'duplicate_id', id }];
  for (const order of [[a, alias], [alias, a]]) {
    const input = { ...snapshot, [kind]: order };
    expect(reviewGate(input, now, 'gate1').issues).toStrictEqual(expected);
    for (const ref of [id, a.value.id]) {
      const record = parsed({ ...approval(input, 'gate1', 1), [kind]: [ref] });
      expect(both(input, record).issues).toStrictEqual([{ code: 'duplicate_id', id: ref }]);
    }
    for (const refs of [[id, a.value.id], [a.value.id, id]]) {
      const record = parsed({ ...approval(input, 'gate1', 1), [kind]: refs });
      const check = () => both(input, record);
      expect(check).not.toThrow();
      expect(check().issues).toStrictEqual(refs.map(id => ({ code: 'duplicate_id', id })));
    }
  }
});

test.each(['questions', 'incompleteness'] as const)('retains each referenced %s spelling when a third definition collides', kind => {
  const files = references('plan')[kind];
  const prefix = kind === 'questions' ? 'Q-' : 'INC-';
  const ids = ['AA', 'Aa', 'aa'].map(suffix => prefix + suffix);
  const sources = files.map((item, i) => source(item.path, { ...item.value, id: ids[i] }));
  for (const order of [sources, sources.toReversed()]) {
    const input = { ...snapshot, [kind]: order };
    const record = approval(input, 'gate1+2', 1);
    for (const refs of [ids.slice(1), ids.slice(1).reverse(), [ids[1], ids[1]]]) {
      const decision = parsed({ ...record, [kind]: refs });
      expect(both(input, decision).issues).toStrictEqual(refs.map(id => ({ code: 'duplicate_id', id })));
    }
  }
});

test.each(['gate2', 'gate1+2'] as const)('preserves every duplicate defeater definition for %s', gate => {
  for (const ids of [['DEF-AA', 'DEF-Aa', 'DEF-aa'], ['DEF-a', 'DEF-a', 'DEF-a']]) {
    const defeaters = ids.map(id => ({ id, requirements: ['REQ-a'], doubt: '取消条件' }));
    const base = withFeature(snapshot, { defeaters });
    const input = gate === 'gate2' ? { ...base, decisions: [approval(base, 'gate1', 1)] } : base;
    const approved = approval(input, gate, 2);
    const expected = ids.slice(1).map(id => ({ code: 'duplicate_id', id }));
    for (const id of ids.slice(1)) {
      const record = parsed({ ...approved, defeaters: [id] });
      const check = () => both(input, record);
      expect(check).not.toThrow();
      expect(check().issues).toStrictEqual(expected);
    }
  }
});

test('keeps a deadline diagnostic when a referenced ledger ID is ambiguous', () => {
  const [a, b] = references('plan').incompleteness;
  const overdue = source(a!.path, { ...a!.value, revisitAt: '2026-02-01' });
  const alias = source(b!.path, { ...b!.value, id: 'INC-A' });
  const input = { ...snapshot, incompleteness: [overdue, alias] };
  const record = parsed({ ...approval(input, 'gate1', 1), incompleteness: ['INC-a'] });
  const check = () => both(input, record);
  expect(check).not.toThrow();
  expect(check().issues).toStrictEqual([
    { code: 'revisit_at_due', id: 'INC-a' }, { code: 'duplicate_id', id: 'INC-a' },
  ]);
});

test('uses the plain decision returned by the schema for aliased patterns and formal targets', () => {
  let pathsRead = 0;
  const shared = ['src/**'];
  Object.defineProperty(shared, 0, { get: () => pathsRead++ ? 'src/a.ts' : 'src/**' });
  const targets = [...first.formalTargets!];
  const original = targets[0]!;
  let targetsRead = 0;
  Object.defineProperty(targets, 0, { get: () => targetsRead++ ? { ...original, policy: 'diagnostic' } : original });
  const record = parsed({ ...first, formalTargets: targets, baseline: {
    ...monitor(first), previousPaths: shared, currentPaths: shared,
  } });
  const next = { ...watched(['src/a.ts'], 'diagnostic'), decisions: [record] };
  expect(reviewedPaths(next).matches).toStrictEqual(allFiles);
  expect(both(next, approval(next, 'gate1', 2)).issues).toStrictEqual(required);
  expect(record.formalTargets).toStrictEqual(first.formalTargets);
});

function retry(input: GateSnapshot, item: DecisionRecord, expected: typeof required) {
  const next = withFeature({ ...input, decisions: [item, first] }, { policyReview: undefined });
  const review = reviewGate(next, now, 'gate1');
  expect(review.previousPlans.map(p => p.id)).toStrictEqual(expected.length ? [first.id, item.id] : [item.id]);
  expect(review.issues).toStrictEqual(expected);
  expect(evaluateGatePlan({ ...next, gate: 'gate1', nowMs: now }).issues).toStrictEqual(expected);
  const result = both(next, approval(next, 'gate1', 3));
  expect(result.issues).toStrictEqual(expected);
  expect(result.validity).toBe(expected.length ? 'stale' : 'valid');
  return next;
}

function unsupportedProjectVersion(record: DecisionRecord) {
  return parsed({ ...record, inputHashes: { ...record.inputHashes, 'qa/project.yaml#schemaVersion': hash('2') } });
}

test('keeps the prior policy and scope when a combined approval records an impossible project version', () => {
  const invalid = unsupportedProjectVersion(second);
  const result = both(narrowed, invalid);
  expect(result.validity).toBe('stale');
  expect(result.issues).toStrictEqual([{ code: 'inputs_changed' }]);
  expect(reviewedPaths(retry(narrowed, invalid, required)).matches).toStrictEqual(allFiles);
});

test('rejects the same impossible project version on both individual gates', () => {
  const plan = approval(narrowed, 'gate1', 2);
  const design = approval({ ...narrowed, decisions: [first, plan] }, 'gate2', 3);
  const scope = (before: DecisionRecord, after: DecisionRecord) =>
    reviewedPaths({ ...narrowed, decisions: [first, before, after] }, 'gate2').matches;
  expect(scope(plan, design)).toStrictEqual(['src/a.ts']);
  const invalid = unsupportedProjectVersion(plan);
  expect(scope(invalid, unsupportedProjectVersion(design))).toStrictEqual(allFiles);
  retry(narrowed, invalid, required);
});

test('retains an applied policy and scope after a legitimate project settings change', () => {
  const updated = { ...narrowed, project: { ...narrowed.project, commonAssumptions: ['海外も対象'] } };
  expect(both(updated, second).issues).toStrictEqual([{ code: 'inputs_changed' }]);
  expect(reviewedPaths(retry(updated, second, [])).matches).toStrictEqual(['src/a.ts']);
});

const total = { modelId: 'MODEL-order', functionId: 'total' };
const sum = { ...total, functionId: 'sum' };
const tax = { ...total, functionId: 'tax' };
const transferIssues = [{ code: 'policy_mapping_invalid', id: 'MODEL-order/total' }];

function transfer(to: (typeof total)[]) {
  return { ...downgrade, mappings: [{ from: total, to }] };
}

function withTargets(input: GateSnapshot, to: (typeof total)[], policyReview?: DecisionRecord['policyReview']) {
  return withFeature(input, {
    formalTargets: to.map(target => ({ ...target, requirements: ['REQ-a'], policy: 'required' })),
    formalModel: { functions: Object.fromEntries(to.map(t => [t.functionId, { requirements: ['REQ-a'] }])) },
    policyReview,
  });
}

function approvedTransfer(to: (typeof total)[]) {
  const input = withTargets(narrowed, to, transfer(to));
  const plan = approval(input, 'gate1', 2);
  expect(both(input, plan).validity).toBe('valid');
  return { ...input, decisions: [first, plan] as const };
}

const transfers = [
  { kind: 'rename', targets: [sum], incomplete: transfer([]) },
  { kind: 'split', targets: [sum, tax], incomplete: transfer([sum]) },
];

test.each(transfers)('rejects an incomplete $kind in a design at or after plan approval', ({ targets, incomplete }) => {
  const planned = approvedTransfer(targets);
  for (const time of [2, 3]) {
    const design = approval(planned, 'gate2', time);
    const { policyReview, ...omitted } = design;
    expect(policyReview).toStrictEqual(transfer(targets));
    for (const record of [design, parsed(omitted)]) {
      expect(both(planned, record).validity).toBe('valid');
    }
    const wrong = parsed({ ...design, policyReview: incomplete });
    const result = both(planned, wrong);
    expect(result.issues).toStrictEqual(transferIssues);
    expect(result.validity).toBe('stale');
    const next = { ...planned, decisions: [...planned.decisions, wrong] };
    expect(reviewedPaths(next, 'gate2').matches).toStrictEqual(allFiles);
    const candidate = approval(next, 'gate2', 4);
    const files = narrowed.watch.files.map(f => f.path === 'src/b.ts' ? edited(f) : f);
    const changed = { ...next, watch: { ...next.watch, files } };
    expect(both(changed, candidate).monitoring).toStrictEqual({ comparison: 'drift', definition: 'unchanged' });
  }
});

test.each(transfers)('rejects an incomplete $kind on an otherwise unchanged plan', ({ targets, incomplete }) => {
  const next = withFeature(approvedTransfer(targets), { policyReview: incomplete });
  for (const gate of ['gate1', 'gate1+2'] as const) {
    expect(evaluateGatePlan({ ...next, gate, nowMs: now }).issues).toStrictEqual(transferIssues);
    expect(reviewGate(next, now, gate).issues).toStrictEqual(transferIssues);
    const result = both(next, approval(next, gate, 3));
    expect(result.issues).toStrictEqual(transferIssues);
    expect(result.validity).toBe('stale');
  }
});

test.each(['single', 'tied'])('checks a retained function alongside a rename after %s approval', kind => {
  const fee = { ...total, functionId: 'fee' };
  const wide = watched(['src/**'], 'required');
  const peer = approval(withTargets(wide, [fee]), 'gate1', 1);
  const decisions = kind === 'tied' ? [first, peer] : [approval(withTargets(wide, [total, fee]), 'gate1+2', 1)];
  const rename = kind === 'tied' ? { ...transfer([sum, fee]), additionalDecisionIds: [peer.id] } : transfer([sum]);
  const input = { ...withTargets(narrowed, [sum, fee], rename), decisions };
  const plan = approval(input, 'gate1', 2);
  expect(both(input, plan).validity).toBe('valid');
  const planned = { ...input, decisions: [...decisions, plan] };
  for (const [to, complete] of [[[], false], [[sum], false], [[fee], false], [[fee, sum], true]] as const) {
    const policyReview = { ...rename, mappings: [...rename.mappings, { from: fee, to }] };
    const changed = withFeature(input, { policyReview });
    const issues = complete ? [] : [{ code: 'policy_mapping_invalid', id: 'MODEL-order/fee' }];
    for (const gate of ['gate1', 'gate1+2'] as const) {
      const result = both(changed, approval(changed, gate, 2));
      expect(result.issues).toStrictEqual(issues);
      expect(result.validity).toBe(complete ? 'valid' : 'stale');
    }
    for (const time of [2, 3]) {
      const record = parsed({ ...approval(planned, 'gate2', time), policyReview });
      const result = both(planned, record);
      expect(result.issues).toStrictEqual(issues);
      expect(result.validity).toBe(complete ? 'valid' : 'stale');
      const next = { ...planned, decisions: [...planned.decisions, record] };
      expect(reviewedPaths(next, 'gate2').matches).toStrictEqual(complete ? ['src/a.ts'] : allFiles);
    }
  }
});

test('checks an uncited peer before a tied plan or its mapping can be reused', () => {
  const fee = { ...total, functionId: 'fee' };
  const peer = approval(withTargets(watched(['src/**'], 'required'), [fee]), 'gate1', 1);
  const rename = transfer([sum, fee]);
  const failure = [{ code: 'policy_mapping_invalid', id: 'MODEL-order/fee' }];
  for (const decisions of [[first, peer], [peer, first]]) {
    const input = { ...withTargets(narrowed, [sum, fee], rename), decisions };
    const accepted = approval(input, 'gate1', 2);
    expect(both(input, accepted).validity).toBe('valid');
    const planned = { ...input, decisions: [...decisions, accepted] };
    for (const to of [[fee, sum], [fee]]) {
      const policyReview = { ...rename, mappings: [...rename.mappings, { from: fee, to }] };
      const changed = withFeature(input, { policyReview });
      const complete = to.includes(sum);
      const issues = complete ? [] : failure;
      const validity = complete ? 'valid' : 'stale';
      for (const gate of ['gate1', 'gate1+2'] as const) {
        expect(evaluateGatePlan({ ...changed, gate, nowMs: now }).issues).toStrictEqual(issues);
        expect(reviewGate(changed, now, gate).issues).toStrictEqual(issues);
        const record = approval(changed, gate, 2);
        const result = both(changed, record);
        expect(result.issues).toStrictEqual(issues);
        expect(result.validity).toBe(validity);
        const next = { ...changed, decisions: [...decisions, record] };
        expect(reviewGate(next, now, 'gate1').issues).toStrictEqual(issues);
        if (gate === 'gate1+2') {
          expect(reviewedPaths(next).matches).toStrictEqual(complete ? ['src/a.ts'] : allFiles);
        } else {
          expect(reviewGate(next, now, 'gate2').prerequisiteDecisionId).toBe(complete ? record.id : undefined);
        }
      }
      const design = parsed({ ...approval(planned, 'gate2', 2), policyReview });
      expect(both(planned, design).issues).toStrictEqual(issues);
      const next = { ...planned, decisions: [...planned.decisions, design] };
      expect(reviewedPaths(next).matches).toStrictEqual(complete ? ['src/a.ts'] : allFiles);
      const later = parsed({ ...approval(planned, 'gate2', 3), policyReview });
      expect(both(planned, later).issues).toStrictEqual(failure);
    }
  }
});

test.each(['gate1', 'gate1+2'] as const)('does not let a failed %s introduce its own mapping source on retry', gate => {
  const fee = { ...total, functionId: 'fee' };
  const peer = approval(withTargets(watched(['src/**'], 'required'), [fee]), 'gate1', 1);
  for (const decisions of [[first], [first, peer]]) {
    const targets = [sum, fee];
    const rename = transfer(targets);
    if (decisions.includes(peer)) rename.mappings.push({ from: fee, to: targets });
    const invalid = { ...rename, mappings: [...rename.mappings, { from: sum, to: [sum] }] };
    let input: GateSnapshot = { ...withTargets(narrowed, targets, invalid), decisions };
    const issues = [{ code: 'policy_mapping_invalid', id: 'MODEL-order/sum' }];
    for (const index of [2, 3, 4]) {
      expect(reviewGate(input, now, gate).issues).toStrictEqual(issues);
      const candidate = approval(input, gate, index);
      const result = both(input, candidate);
      expect(result.validity).toBe('stale');
      expect(result.issues).toStrictEqual(issues);
      input = { ...input, decisions: [...input.decisions, candidate] };
      expect(reviewedPaths(input).matches).toStrictEqual(allFiles);
    }
    const corrected = withFeature(input, { policyReview: rename });
    expect(both(corrected, approval(corrected, gate, 5)).validity).toBe('valid');
    const cited = { ...invalid, additionalDecisionIds: [input.decisions.at(-1)!.id] };
    expect(reviewGate(withFeature(input, { policyReview: cited }), now, gate).issues).toStrictEqual([]);
    const lost = withTargets(input, [sum], transfer([sum]));
    expect(reviewGate(lost, now, gate).issues).toStrictEqual(
      input.decisions.slice(1).map(({ id }) => ({ code: 'policy_review_required', id })),
    );
  }
});

test('checks a design mapping against the recorded targets without accepting an invalid prerequisite', () => {
  const planned = approvedTransfer([sum]);
  const plan = planned.decisions[1];
  const design = approval(planned, 'gate2', 3);
  expect(both(planned, design).validity).toBe('valid');
  const invalid = { ...planned, decisions: [first, unsupportedProjectVersion(plan)] };
  const result = both(invalid, design);
  expect(result.validity).toBe('stale');
  expect(result.issues).toStrictEqual([{ code: 'prerequisite_changed' }]);
  expect(reviewedPaths({ ...invalid, decisions: [...invalid.decisions, design] }, 'gate2').matches).toStrictEqual(allFiles);
  const wrong = parsed({ ...design, policyReview: transfer([total]) });
  expect(both(invalid, wrong).issues).toStrictEqual([
    { code: 'policy_mapping_invalid', id: 'MODEL-order/total' }, { code: 'prerequisite_changed' },
  ]);
  const missing = parsed({ ...design, prerequisiteDecisionId: 'GATE1-missing' });
  expect(both(invalid, missing).issues).toStrictEqual([
    { code: 'policy_review_required', id: plan.id }, ...transferIssues,
    { code: 'undefined_reference', id: 'GATE1-missing' }, { code: 'prerequisite_changed' },
  ]);
});

test('keeps a recovered undeclared charter decisive when a declared charter changes', () => {
  const out = charter('SES-out');
  const rogue = charter('SES-rogue');
  const edited = { ...out, bytes: Buffer.concat([out.bytes, Buffer.from(' ')]) };
  for (const extra of [[], [rogue]]) {
    const input = { ...declared, charters: [out, ...extra] };
    const record = approval(input, 'gate1+2', 2);
    expect(both(input, record).issues).toStrictEqual(extra.length ? [{ code: 'undeclared_design_model', id: 'SES-rogue' }] : []);
    const next = { ...input, decisions: [first, record], charters: [edited, ...extra] };
    expect(reviewGate(next, now, 'gate1').previousPlans).toStrictEqual(extra.length ? [first, record] : [record]);
    expect(reviewedPaths(next).matches).toStrictEqual(extra.length ? allFiles : ['src/a.ts']);
  }
});

const aliases = ['REQ-a', 'REQ-A'];
const q = (requirements: string[]) => source('qa/questions/Q-a.yaml', { ...question, scope: 'design', requirements } as const);
const inc = (refs: { requirements: string[] } | { defeaters: string[] }) =>
  source('qa/incompleteness/INC-a.yaml', { ...waiver, scope: 'design', ...refs } as const);

test.each([
  ['charter', { ...declared, charters: [charter('SES-out', aliases)] }],
  ['question', { ...narrowed, questions: [q(aliases)] }],
  ['waiver', { ...narrowed, incompleteness: [inc({ defeaters: ['DEF-a', 'DEF-A'] })] }],
  ['waiver and question', { ...narrowed, questions: [q(['REQ-b'])], incompleteness: [inc({ requirements: ['REQ-B'] })] }],
  ['charter and question', { ...declared, charters: [charter('SES-out', ['REQ-b'])], questions: [q(['REQ-B'])] }],
  ['formal target and waiver', { ...narrowed, incompleteness: [inc({ requirements: ['REQ-A'] })] }],
] as const)('rejects conflicting reference spellings in the recovered %s after a feature edit', (_, input) => {
  const record = approval(input, 'gate1+2', 2);
  expect(both(input, record).validity).toBe('stale');
  expect(reviewedPaths(retry(input, record, required)).matches).toStrictEqual(allFiles);
});

test('rejects spelling conflicts inside the policy snapshot without a matching feature', () => {
  const record = { ...second, formalTargets: [{ ...second.formalTargets![0]!, requirements: aliases }] };
  const next = { ...watched(['src/a.ts'], 'diagnostic'), decisions: [record, first] };
  expect(reviewGate(next, now, 'gate1').previousPlans).toStrictEqual([first, record]);
  expect(reviewedPaths(next).matches).toStrictEqual(allFiles);
});

test('accepts repeated identical references across recovered files and ignores unrelated spellings', () => {
  const input = { ...declared, questions: [q(['REQ-a'])], charters: [charter('SES-out')],
    incompleteness: [inc({ requirements: ['REQ-a'] })] };
  const record = approval(input, 'gate1+2', 2);
  expect(both(input, record).validity).toBe('valid');
  const next = retry({ ...input, charters: [...input.charters, charter('SES-other', ['REQ-A'], 'FEAT-other')] }, record, []);
  expect(reviewedPaths(next).matches).toStrictEqual(['src/a.ts']);
});

function monitor(record: DecisionRecord): WatchBaseline {
  if (!record.baseline?.currentPaths) expect.fail('監視基準点が必要です');
  return record.baseline;
}

test.each([
  ['self recovery', { reconfirmedDecisionIds: [second.id] }],
  ['broken continuity', { previousPaths: ['src/other.ts'] }],
  ['duplicate recovery', { currentPaths: ['src/b.ts'], reconfirmedDecisionIds: [first.id, first.id] }],
  ['invalid current pattern', { currentPaths: ['src/@(..)'] }],
  ['invalid previous pattern', { previousPaths: ['src/[.]'] }],
  ['missing method', { method: undefined }],
  ['mixed legacy fields', { commit: 'abc' }],
] as const)('preserves the required policy after a combined approval with %s', (_, patch) => {
  const baseline = Object.assign(structuredClone(monitor(second)), patch);
  const record = { ...second, baseline };
  const saved = { ...narrowed, decisions: [first, record] };
  expect(evaluateGateDecisions(saved, now).gate2.validity).toBe('unverified');
  expect(reviewGate(saved, now, 'gate1').previousPlans).toStrictEqual([first, record]);
  const next = retry(narrowed, record, required);
  expect(reviewGate(next, now, 'gate1+2').watch).toStrictEqual({ ok: false, reason: 'paths_unknown' });
});

test('does not conflate a missing snapshot baseline with a legacy identity or ordinary drift', () => {
  retry(narrowed, { ...second, baseline: undefined }, required);
  for (const baseline of [{ commit: 'abc' }, { digest: 'legacy' }]) {
    const next = retry(narrowed, { ...second, baseline }, []);
    expect(reviewGate(next, now, 'gate1+2').watch).toStrictEqual({ ok: false, reason: 'paths_unknown' });
  }
  const changed = { ...narrowed, watch: { ...narrowed.watch, files: [file('src/a.ts', 'changed')] } };
  expect(both(changed, second).monitoring).toStrictEqual({ comparison: 'drift', definition: 'unchanged' });
  retry(changed, second, []);
});

test('takes a single snapshot of baseline fields and their array elements', () => {
  let reads = 0;
  let elements = 0;
  const paths = ['src/**'];
  Object.defineProperty(paths, 0, { get: () => elements++ ? 'src/a.ts' : 'src/**' });
  const baseline = { ...monitor(first), get currentPaths() { return reads++ ? ['src/a.ts'] : paths; } };
  const next = { ...narrowed, decisions: [{ ...first, baseline }] };
  expect(reviewedPaths(next).matches).toStrictEqual(allFiles);
  expect([reads, elements]).toStrictEqual([1, 1]);
});

test('keeps a sparse current definition unknown while comparing saved code normally', () => {
  const input = { ...snapshot, feature: { ...snapshot.feature, plan: { ...plan, watchPaths: Array<string>(1) } } };
  const result = both(input, approval(snapshot, 'gate1+2', 1));
  expect(result.monitoring).toStrictEqual({ definition: 'unknown', comparison: 'match' });
  expect(result.issues).toStrictEqual([{ code: 'paths_unknown' }]);
});

test('reports an independent missing defeater once per ledger and decision reference', () => {
  const id = 'DEF-missing';
  const missing = { code: 'undefined_reference', id };
  const input = { ...snapshot, incompleteness: [inc({ defeaters: [id] })] };
  const record = approval(input, 'gate1+2', 1);
  for (const defeaters of [[], [id], [id, id]]) {
    expect(both(input, { ...record, defeaters }).issues).toStrictEqual([missing, ...defeaters.map(() => missing)]);
  }
});

test('counts each local session once when it also collides with a foreign session', () => {
  const local = charter('SES-out');
  const copy = { ...local, path: 'qa/exploratory/copy.md' };
  const foreign = { ...charter('SES-OUT', ['REQ-a'], 'FEAT-other'), path: 'qa/exploratory/other.md' };
  const issue = { code: 'duplicate_id', id: 'SES-out' };
  expect(reviewGate({ ...declared, charters: [local, copy, foreign] }, now, 'gate1+2').issues)
    .toStrictEqual([issue, issue]);
});

test.each([
  ['another feature', { feature: 'FEAT-other' }],
  ['another scope', { scope: 'design' }],
] as const)('checks selected paths against unselected files from %s', (_, patch) => {
  const selected = source('qa/incompleteness/INC-one.yaml', waiver);
  const other = source('qa/incompleteness/INC-ONE.yaml', { ...waiver, id: 'INC-other', ...patch });
  const input = { ...snapshot, incompleteness: [other, selected] };
  const issues = [{ code: 'traceability_bypass', id: plan.featureId }];
  expect(reviewGate(input, now, 'gate1').issues).toStrictEqual(issues);
  expect(evaluateGatePlan({ ...input, gate: 'gate1', nowMs: now }).issues).toStrictEqual(issues);
  expect(both(input, approval(input, 'gate1', 1)).issues).toStrictEqual(issues);
  const unrelated = { ...input, incompleteness: [other, source(selected.path, { ...waiver, ...patch })] };
  expect(both(unrelated, approval(unrelated, 'gate1', 1)).validity).toBe('valid');
});

test.each(['gate1', 'gate1+2'] as const)('distinguishes the positions of missing policy references in %s', gate => {
  const earlier = approval(snapshot, 'gate1', 0);
  const prior = approval(snapshot, 'gate1', 1);
  const id = 'GATE1-missing';
  const missing = { code: 'undefined_reference', id };
  const mismatch = { code: 'policy_snapshot_mismatch' };
  const primary = { ...downgrade, previousDecisionId: id };
  const additional = { ...downgrade, previousDecisionId: prior.id, additionalDecisionIds: [id] };
  const shifted = { ...additional, additionalDecisionIds: [earlier.id, id] };
  for (const [policyReview, stored] of [[primary, additional], [additional, primary], [additional, shifted]] as const) {
    const input = withFeature({ ...snapshot, decisions: [prior, earlier] }, { policyReview });
    const record = approval(input, gate, 2);
    expect(both(input, record).issues).toStrictEqual([missing]);
    expect(both(input, { ...record, policyReview: stored }).issues).toStrictEqual([missing, missing, mismatch]);
  }
});

test('checks a supplied baseline in a value-only history and permits absent monitoring data there', () => {
  const { plan, design } = watched(['src/a.ts'], 'diagnostic').feature;
  const input = { plan, design, gate: 'gate1' as const, nowMs: now, questions: [], charters: [], incompleteness: [] };
  const check = (baseline: DecisionRecord['baseline']) =>
    evaluateGatePlan({ ...input, decisionHistory: [first, { ...second, baseline }] }).issues;
  expect(check(undefined)).toStrictEqual([]);
  expect(check({ ...monitor(second), previousPaths: ['wrong/**'] })).toStrictEqual(required);
});

test('does not treat malformed single-field baselines as legacy identities', () => {
  for (const baseline of [{ commit: ' ' }, { digest: '' }, { other: 'abc' }, { commit: 'abc', digest: 'old' }, { commit: 2 }]) {
    const item = { ...second, baseline: baseline as DecisionRecord['baseline'] };
    retry(narrowed, item, required);
  }
});

test.each(['gate1', 'gate1+2'] as const)('retains ambiguous policy references at distinct positions for %s', gate => {
  const earlier = approval(snapshot, 'gate1', 0);
  const id = 'GATE1-ambiguous';
  const duplicate = { code: 'duplicate_id', id };
  const primary = { ...downgrade, previousDecisionId: id };
  const additional = { ...downgrade, previousDecisionId: earlier.id, additionalDecisionIds: [id] };
  const repeated = { ...primary, additionalDecisionIds: [id] };
  for (const owner of ['FEAT-other', plan.featureId]) {
    const decisions = [earlier, { ...earlier, id, feature: owner }, { ...earlier, id, feature: 'FEAT-third' }];
    const input = withFeature({ ...snapshot, decisions }, { policyReview: primary });
    const record = approval(input, gate, 1);
    expect(both(input, record).issues).toStrictEqual([duplicate]);
    for (const policyReview of [additional, repeated]) {
      expect(both(input, { ...record, policyReview }).issues)
        .toStrictEqual([duplicate, duplicate, { code: 'policy_snapshot_mismatch' }]);
    }
    const bothFields = withFeature(input, { policyReview: repeated });
    expect(reviewGate(bothFields, now, gate).issues).toStrictEqual([duplicate, duplicate]);
    expect(both(bothFields, approval(bothFields, gate, 1)).issues).toStrictEqual([duplicate, duplicate]);
  }
});

test('keeps policy obligations distinct by both decision ID and diagnosis', () => {
  const missing = 'GATE1-missing';
  const policyReview = { ...downgrade, previousDecisionId: missing };
  const input = { ...watched(['src/**'], 'required'), decisions: [first, { ...first, feature: 'FEAT-other' }] };
  const record = { ...approval(input, 'gate1', 2), formalTargets: second.formalTargets, policyReview };
  expect(both(input, record).issues).toStrictEqual([
    { code: 'duplicate_id', id: first.id }, { code: 'undefined_reference', id: missing },
    ...required, { code: 'policy_snapshot_mismatch' },
  ]);
  const other = { ...first, id: 'GATE12-other' };
  const reviewed = { ...watched(['src/a.ts'], 'diagnostic', downgrade), decisions: [first, other] };
  const changed = { ...approval(reviewed, 'gate1', 2), policyReview: { ...downgrade, previousDecisionId: other.id } };
  expect(both(reviewed, changed).issues).toStrictEqual([
    { code: 'policy_review_required', id: other.id }, ...required, { code: 'policy_snapshot_mismatch' },
  ]);
});

test('does not suppress a recorded reference when the retired plan is no longer assessed', () => {
  const id = 'GATE1-missing';
  const input = withFeature(snapshot, {
    requirements: [], retired: { requirements: ['REQ-a'] }, policyReview: { ...downgrade, previousDecisionId: id },
  });
  expect(both(input, approval(input, 'gate1', 1)).issues).toStrictEqual([
    { code: 'feature_retired', id: plan.featureId }, { code: 'undefined_reference', id },
  ]);
});

test('uses the same Git scope for review and checking a combined candidate', () => {
  const input = watched(['src/a.ts']);
  const current = { kind: 'git', source: 'HEAD', previousPaths: ['src/a.ts'] } as const;
  const candidate = approval({ ...input, watch: { ...input.watch, environment: current } }, 'gate1+2', 1);
  function changing(previousPaths: readonly string[] | 'unknown') {
    let reads = 0;
    const watch = { ...input.watch, get environment() { return reads++ ? current : { ...current, previousPaths }; } };
    return { ...input, watch };
  }
  expect(reviewedPaths(changing(['src/**'])).matches).toStrictEqual(allFiles);
  let reads = 0;
  const outer = { ...input, get watch() {
    return { ...input.watch, environment: reads++ ? current : { kind: 'unknown' as const } };
  } };
  expect(evaluateGateCandidate(outer, now, candidate).issues).toStrictEqual([{ code: 'environment_unknown' }]);
  for (const [scope, code] of [[['src/**'], 'baseline_changed'], ['unknown', 'paths_unknown']] as const) {
    const result = evaluateGateCandidate(changing(scope), now, candidate);
    expect(result.validity).toBe('unverified');
    expect(result.issues).toStrictEqual([{ code }]);
  }
});

test('keeps the reviewed plan and monitor on the same definition as the approval inputs', () => {
  const input = watched(['src/**']);
  const record = approval(input, 'gate1+2', 1);
  function changing() {
    let reads = 0;
    const paths = ['src/**'];
    Object.defineProperty(paths, 0, { get: () => reads++ ? 'src/a.ts' : 'src/**' });
    return { ...input, feature: { ...input.feature, plan: { ...input.feature.plan, watchPaths: paths } } };
  }
  const review = reviewGate(changing(), now, 'gate1+2');
  expect(review.watch).toStrictEqual(reviewedPaths(input));
  expect(review.plan.watchPaths).toStrictEqual(['src/**']);
  expect(evaluateGateCandidate(changing(), now, record).validity).toBe('valid');
  expect(evaluateGateDecisions({ ...changing(), decisions: [record] }, now).gate2.validity).toBe('valid');
});

test.each([null, undefined])('keeps the saved comparison with %s as the current definition', watchPaths => {
  const current = { ...plan };
  Object.assign(current, { watchPaths });
  const input = { ...snapshot, feature: { ...snapshot.feature, plan: current } };
  const check = () => both(input, approval(snapshot, 'gate1+2', 1));
  expect(check).not.toThrow();
  expect(check().monitoring).toStrictEqual({ definition: 'unknown', comparison: 'match' });
  expect(check().issues).toStrictEqual([{ code: 'paths_unknown' }]);
});

test('rejects an unreadable recovery scope without losing the saved code comparison', () => {
  const input = watched(['src/a.ts']);
  const old = { ...approval(input, 'gate1+2', 1), baseline: { commit: 'old' } };
  function retryWith(previousPaths: string[]) {
    const recovery = { previousPaths, reconfirmedDecisionIds: [old.id] };
    return { ...input, decisions: [old], watch: { ...input.watch, recovery } };
  }
  const record = approval(retryWith(['src/a.ts']), 'gate1+2', 2);
  for (const pattern of ['src/.?', 'src/[.]/a.ts', 'src/../x', 'src/@(unclosed']) {
    const next = retryWith(['src/a.ts', pattern]);
    expect(reviewGate(next, now, 'gate1+2').watch).toStrictEqual({ ok: false, reason: 'paths_unknown' });
    expect(evaluateGateCandidate(next, now, record)).toStrictEqual({
      decision: record, validity: 'unverified', issues: [{ code: 'paths_unknown' }],
      monitoring: { comparison: 'match', definition: 'unknown' },
    });
    expect(evaluateGateDecisions({ ...next, decisions: [old, record] }, now).gate2.validity).toBe('valid');
  }
});

test.each(['questions', 'incompleteness'] as const)('binds the same %s path for selection and approval', field => {
  const files = {
    questions: [source('qa/questions/Q-1.yaml', question),
      source('qa/questions/Q-2.yaml', { ...question, id: 'Q-other', scope: 'design' } as const)],
    incompleteness: [source('qa/incompleteness/INC-1.yaml', waiver),
      source('qa/incompleteness/INC-2.yaml', { ...waiver, id: 'INC-other', scope: 'design' } as const)],
  };
  const input = { ...snapshot, ...files };
  const selected = files[field][0]!;
  const other = files[field][1]!;
  const record = approval(input, 'gate1', 1);
  const inputHashes = { ...record.inputHashes, [other.path]: record.inputHashes[selected.path]! };
  delete inputHashes[selected.path];
  const wrong = { ...record, inputHashes };
  function changing() {
    let reads = 0;
    const entry = { ...selected, get path() { return reads++ ? other.path : selected.path; } };
    return { ...input, [field]: [entry, other] };
  }
  const expected = Object.assign(Object.create(null), record.inputHashes);
  expect(reviewGate(changing(), now, 'gate1').inputHashes).toStrictEqual(expected);
  expect(evaluateGateCandidate(changing(), now, record).validity).toBe('valid');
  expect(evaluateGateCandidate(changing(), now, wrong).issues).toStrictEqual([{ code: 'inputs_changed' }]);
  expect(evaluateGateDecisions({ ...changing(), decisions: [wrong] }, now).gate1.validity).toBe('stale');
});

test.each(['gate2', 'gate1+2'] as const)('does not count a shared managed file as deleted code at %s', gate => {
  const entry = source('qa/questions/Q-answer.yaml', question);
  const code = { path: 'src/old.yaml', bytes: entry.bytes };
  const input = { ...snapshot, questions: [entry], watch: { ...snapshot.watch, files: [entry, code] } };
  const decisions = gate === 'gate2' ? [approval(input, 'gate1', 1)] : [];
  const record = approval({ ...input, decisions }, gate, 2);
  function removed() {
    let reads = 0;
    const shared = { ...entry, get path() { return reads++ ? code.path : entry.path; } };
    return { ...input, decisions, questions: [shared], watch: { ...input.watch, files: [shared] } };
  }
  expect(reviewedPaths(removed(), gate).matches).toStrictEqual([]);
  const expected = {
    decision: record, validity: 'unverified', issues: [{ code: 'baseline_changed' }],
    monitoring: { comparison: 'drift', definition: 'unchanged' },
  };
  expect(evaluateGateCandidate(removed(), now, record)).toStrictEqual(expected);
  expect(evaluateGateDecisions({ ...removed(), decisions: [...decisions, record] }, now).gate2).toStrictEqual(expected);
});
