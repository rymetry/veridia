import { expect, test } from 'vitest';
import {
  parseDecision, parseDesign, parseIncompleteness, parsePlan,
  type DecisionRecord, type GateKind, type IncompletenessRecord,
} from '@veridia/schema';
import { evaluateGateCandidate, evaluateGateDecisions, evaluateGatePlan, reviewGate, type GatePlanInput, type GateSnapshot } from '../src/index.ts';
import { audit, decision, featureText, file, hash, now, plan, project, question, snapshot, waiver } from './gate-fixtures.ts';

function withFeature(input: GateSnapshot, changes: object) {
  const text = JSON.stringify({ ...JSON.parse(Buffer.from(input.feature.bytes).toString()), ...changes });
  const parsed = parsePlan(JSON.parse(text));
  const design = parseDesign(JSON.parse(text));
  if (!parsed.ok || !design.ok) expect.fail(JSON.stringify([parsed, design]));
  return { ...input, feature: { ...file(input.feature.path, text), plan: parsed.value, design: design.value } };
}

function approval(input: GateSnapshot, gate: GateKind, index: number): DecisionRecord {
  const review = reviewGate(input, now, gate);
  const parsed = parseDecision({
    ...decision(gate, index), inputHashes: review.inputHashes, proof: review.proof,
    ...(gate === 'gate2' ? { prerequisiteDecisionId: review.prerequisiteDecisionId } : { formalTargets: review.formalTargets }),
    ...(review.plan.policyReview && { policyReview: review.plan.policyReview }),
    ...(review.watch?.ok ? { baseline: review.watch.baseline } : {}),
  });
  if (!parsed.ok) expect.fail(JSON.stringify(parsed.problems));
  return parsed.value;
}

const monitored = { comparison: 'match', definition: 'unchanged' };

function chain() {
  const g1 = approval(snapshot, 'gate1', 1);
  const planned = { ...snapshot, decisions: [g1] };
  const g2 = approval(planned, 'gate2', 2);
  const pair = { ...snapshot, decisions: [g2, g1] };
  const combined = approval(pair, 'gate1+2', 3);
  const together = { ...snapshot, decisions: [combined, g2, g1] };
  return { g1, planned, g2, pair, combined, together };
}

function both(input: GateSnapshot, item: DecisionRecord, clock = now) {
  const proposed = evaluateGateCandidate(input, clock, item);
  const saved = evaluateGateDecisions({ ...input, decisions: [...input.decisions, item] }, clock);
  const result = item.gate === 'gate1' ? saved.gate1 : saved.gate2;
  expect(proposed).toStrictEqual(result);
  return result;
}

test('reports missing prerequisites and unrecoverable policy history without throwing', () => {
  const old = decision('gate1', 1);
  const legacy = { ...snapshot, decisions: [old] };
  for (const [input, gate, issue] of [
    [snapshot, 'gate2', { code: 'gate1_required' }],
    [legacy, 'gate1', { code: 'policy_review_required', id: old.id }],
  ] as const) {
    const review = () => reviewGate(input, now, gate);
    expect(review).not.toThrow();
    expect(review()).toMatchObject({ issues: [issue], prerequisiteDecisionId: undefined });
  }
});

test('expands combined approvals in both slots and requires a later individual plan', () => {
  const { g1, planned, g2, pair, combined, together } = chain();
  const none = { validity: 'none', issues: [] };
  expect(evaluateGateDecisions(snapshot, now)).toStrictEqual({ gate1: none, gate2: none });
  expect(both(snapshot, g1)).toStrictEqual({ validity: 'valid', decision: g1, issues: [] });
  expect(both(planned, g2)).toStrictEqual({ validity: 'valid', decision: g2, issues: [], monitoring: monitored });
  expect(both(pair, combined)).toStrictEqual({ validity: 'valid', decision: combined, issues: [], monitoring: monitored });
  expect(reviewGate(pair, now, 'gate1').prerequisiteDecisionId).toBeUndefined();
  expect(reviewGate(pair, now, 'gate1+2').prerequisiteDecisionId).toBeUndefined();
  const active = { validity: 'valid', decision: combined, issues: [] };
  expect(evaluateGateDecisions(together, now)).toStrictEqual({ gate1: active, gate2: { ...active, monitoring: monitored } });
  expect(reviewGate(together, now, 'gate2')).toMatchObject({
    issues: [{ code: 'gate1_required' }], prerequisiteDecisionId: undefined, previousPlans: [combined],
  });

  const transition = { ...g2, ...decision('gate2', 4), inputHashes: g2.inputHashes, baseline: combined.baseline };
  for (const prerequisiteDecisionId of [g1.id, combined.id]) {
    const result = both(together, { ...transition, prerequisiteDecisionId });
    expect(result.validity).toBe('stale');
    expect(result.issues).toStrictEqual([
      ...(prerequisiteDecisionId === combined.id ? [{ code: 'traceability_bypass', id: combined.id }] : []),
      { code: 'prerequisite_changed' },
    ]);
  }

  const renewed = approval(together, 'gate1', 5);
  const refreshed = { ...together, decisions: [...together.decisions, renewed] };
  expect(evaluateGateDecisions(refreshed, now).gate2).toStrictEqual({
    validity: 'stale', decision: combined, monitoring: monitored, issues: [{ code: 'prerequisite_changed' }],
  });
  const design = approval(refreshed, 'gate2', 6);
  expect(design.prerequisiteDecisionId).toBe(renewed.id);
  expect(both(refreshed, design)).toStrictEqual({ validity: 'valid', decision: design, issues: [], monitoring: monitored });
  expect(both(refreshed, { ...design, prerequisiteDecisionId: g1.id }).issues)
    .toStrictEqual([{ code: 'prerequisite_changed' }]);
  expect(both(refreshed, { ...design, decidedAt: transition.decidedAt }).issues)
    .toStrictEqual([{ code: 'prerequisite_changed' }]);
  expect(evaluateGateCandidate(refreshed, now, g1))
    .toStrictEqual({ validity: 'invalid', issues: [{ code: 'decision_superseded' }] });
});

test('rejects expired, superseded and missing prerequisites without falling back to older records', () => {
  const { g1, g2, pair } = chain();
  const removed = { ...snapshot, decisions: [g2, { ...g1, feature: 'FEAT-other' }] };
  expect(evaluateGateDecisions(removed, now)).toStrictEqual({
    gate1: { validity: 'none', issues: [] },
    gate2: { validity: 'stale', decision: g2, monitoring: monitored, issues: [
      { code: 'foreign_reference', id: g1.id }, { code: 'prerequisite_changed' },
    ] },
  });
  expect(evaluateGateDecisions({ ...removed, decisions: [g2] }, now).gate2.issues)
    .toStrictEqual([{ code: 'undefined_reference', id: g1.id }, { code: 'prerequisite_changed' }]);
  expect(evaluateGateDecisions({ ...removed, decisions: [g2, g1] }, now).gate2.validity).toBe('valid');
  const invalid = { ...g1, ...decision('gate1', 4) };
  const latest = evaluateGateDecisions({ ...pair, decisions: [g1, invalid, g2] }, now);
  expect(latest.gate1).toStrictEqual({ validity: 'stale', decision: invalid, issues: [{ code: 'inputs_changed' }] });
  expect(latest.gate2.issues).toStrictEqual([{ code: 'prerequisite_changed' }]);
  const later = { ...g1, ...decision('gate1', 7), inputHashes: g1.inputHashes };
  expect(both(pair, later).validity).toBe('valid');
  const rejected = { ...decision('gate1', 5), outcome: 'rejected' as const };
  const rejectedPair = { ...pair, decisions: [g2, rejected, g1] };
  expect(evaluateGateDecisions(rejectedPair, now).gate2.issues).toEqual([{ code: 'prerequisite_changed' }]);
  expect(reviewGate(rejectedPair, now, 'gate2').issues).toEqual([{ code: 'gate1_required' }]);
  expect(reviewGate(rejectedPair, now, 'gate1').previousPlans).toEqual([g1]);
});

test.each(['gate1', 'gate2', 'gate1+2'] as const)('does not resurrect approvals after %s rejection', (gate) => {
  const { g1, g2, combined, together } = chain();
  const rejected = { ...decision(gate, 4), outcome: 'rejected' as const };
  const input = { ...together, decisions: [g1, rejected, g2, combined] };
  const { gate1, gate2 } = evaluateGateDecisions(input, now);
  const denied = { validity: 'invalid', decision: rejected, issues: [{ code: 'rejected' }] };
  if (gate !== 'gate2') expect(gate1).toStrictEqual(denied);
  else expect(gate1.validity).toBe('valid');
  if (gate !== 'gate1') expect(gate2).toStrictEqual(denied);
  else expect(gate2).toMatchObject({ validity: 'stale', issues: [{ code: 'prerequisite_changed' }] });
  const next = approval(input, 'gate1+2', 5);
  expect(both(input, next).validity).toBe('valid');
});

test.each(['gate1', 'gate2'] as const)('requires a new decision when %s conflicts with a simultaneous combined approval', (gate) => {
  const { g1, combined, together } = chain();
  const rejected = { ...decision(gate, 4), outcome: 'rejected' as const, decidedAt: '2026-03-01T09:00:00.0030+09' };
  for (const decisions of [[g1, rejected, combined], [combined, rejected, g1]]) {
    const result = evaluateGateDecisions({ ...snapshot, decisions }, now);
    expect(result[gate]).toStrictEqual({ validity: 'invalid', issues: [{ code: 'decision_conflict' }] });
    expect(result.gate2).toStrictEqual({ validity: 'invalid', issues: [{ code: 'decision_conflict' }] });
  }
  const earlier = { ...rejected, decidedAt: '2026-03-01T00:00:00.0029999Z' };
  expect(evaluateGateDecisions({ ...snapshot, decisions: [earlier, ...together.decisions] }, now)[gate].validity)
    .toBe('valid');
});

test('compares complete hash maps and propagates project changes through the prerequisite', () => {
  const { g1, pair, together } = chain();
  const keys = Object.keys(g1.inputHashes);
  const extra = { ...g1.inputHashes, 'qa/features/extra.yaml': hash('extra') };
  const missing = Object.fromEntries(Object.entries(g1.inputHashes).slice(1));
  const changed = { ...g1.inputHashes, [keys[0]!]: hash('stale') };
  for (const inputHashes of [extra, missing, changed]) {
    expect(both(snapshot, { ...g1, inputHashes }).issues).toStrictEqual([{ code: 'inputs_changed' }]);
  }
  const reversed = Object.fromEntries(Object.entries(g1.inputHashes).reverse());
  expect(both(snapshot, { ...g1, inputHashes: reversed }).validity).toBe('valid');
  for (const patch of [
    { exitCriteria: [] }, { valueProfile: { impact: { ...project.valueProfile.impact, 5: '甚大' } } },
  ]) {
    const updated = { ...pair, project: { ...project, ...patch } };
    expect(evaluateGateDecisions(updated, now).gate2.issues).toStrictEqual([{ code: 'prerequisite_changed' }]);
    expect(evaluateGateDecisions({ ...together, project: updated.project }, now).gate1.issues)
      .toStrictEqual([{ code: 'inputs_changed' }]);
  }
  const assumptions = { ...pair, project: { ...project, commonAssumptions: ['変更'] } };
  expect(evaluateGateDecisions(assumptions, now).gate2.issues)
    .toStrictEqual([{ code: 'inputs_changed' }, { code: 'prerequisite_changed' }]);
  const environment = { ...pair, project: { ...project, allowedEnvironments: [] } };
  expect(evaluateGateDecisions(environment, now)).toStrictEqual(evaluateGateDecisions(pair, now));
});

test('checks plan and design questions, ledger scope, owner, path and raw bytes', () => {
  const { g1, pair } = chain();
  function source<T>(path: string, value: T) {
    return { ...file(path, JSON.stringify(value)), value };
  }
  const asked = source('qa/questions/Q-answer.yaml', question);
  const entry = source('qa/incompleteness/INC-waiver.yaml', waiver);
  const input = { ...snapshot, questions: [asked], incompleteness: [entry] };
  const approved = approval(input, 'gate1', 1);
  const deadline = Date.parse(waiver.revisitAt);
  expect(both(input, approved, deadline - 1).validity).toBe('valid');
  expect(both(input, approved, deadline).issues).toStrictEqual([{ code: 'revisit_at_due', id: waiver.id }]);
  for (const patch of [
    { questions: [] }, { incompleteness: [] },
    { questions: [{ ...asked, path: 'qa/questions/Q-b.yaml' }] },
    { incompleteness: [{ ...entry, bytes: Buffer.from(JSON.stringify(waiver) + ' '), sha256: hash(entry.bytes) }] },
  ]) {
    expect(both({ ...input, ...patch }, approved).issues).toStrictEqual([{ code: 'inputs_changed' }]);
  }
  const { id, feature, schemaVersion, scope } = question;
  const open = source(asked.path, {
    id, feature, schemaVersion, scope, source: question.source, question: question.question, status: 'open' as const,
  });
  const design = source(asked.path, { ...open.value, scope: 'design' as const });
  const due = source(entry.path, { ...waiver, scope: 'design' as const, revisitAt: '2026-02-28' });
  const edited = { ...pair, questions: [design], incompleteness: [due] };
  const result = evaluateGateDecisions(edited, now);
  expect(result.gate1.validity).toBe('valid');
  expect(result.gate2.issues).toStrictEqual([
    { code: 'open_question', id: question.id }, { code: 'revisit_at_due', id: waiver.id }, { code: 'inputs_changed' },
  ]);
  expect(both({ ...input, questions: [open] }, approved).issues)
    .toStrictEqual([{ code: 'open_question', id: question.id }, { code: 'inputs_changed' }]);
  expect(both({ ...snapshot, questions: [asked] }, g1).issues).toStrictEqual([{ code: 'inputs_changed' }]);
  expect(both({ ...snapshot, questions: [source(asked.path, { ...question, feature: 'FEAT-other' })] }, g1).validity)
    .toBe('valid');
});

test('preserves all audit evidence and rejects mandatory and optional audit failures', () => {
  const { g1 } = chain();
  const standard = withFeature(snapshot, {
    tailoring: 'standard-e2e', structuredModel: {},
    designModes: [{ mode: 'structured-model', id: 'MODEL-test', requirements: ['REQ-a'], risks: ['RISK-REQ-a'] }],
  });
  const item = approval(standard, 'gate1+2', 1);
  const summary = audit(item.inputHashes);
  const context = { ...summary, independentExpectations: ['100'], rationale: ['規約'], discrepancies: [], unverified: ['為替'] };
  expect(both(standard, item).issues).toEqual([{ code: 'audit_missing' }]);
  expect(both(standard, { ...item, audit: summary }).validity).toBe('valid');
  const review = reviewGate(standard, now, 'gate1+2', context);
  expect(review).toMatchObject({ issues: [], auditRequired: true, audit: context });
  expect(reviewGate(standard, now, 'gate1+2', { ...context, rationale: ['改定規約'] }).audit).not.toEqual(review.audit);
  expect(both(standard, { ...item, audit: { ...summary, inputHashes: {} } }).issues)
    .toStrictEqual([{ code: 'audit_inputs_changed' }]);
  const optional = audit(g1.inputHashes);
  for (const severity of ['P0', 'P1'] as const) {
    const invalid = { ...optional, unresolvedFindings: { ...optional.unresolvedFindings, [severity]: 1 } };
    expect(both(snapshot, { ...g1, audit: invalid }).issues).toStrictEqual([{ code: 'audit_findings' }]);
  }
});

test('uses the reviewed policy, design and proof identity for an allocated formal function', () => {
  const target = { modelId: 'MODEL-test', functionId: 'total', requirements: ['REQ-a'], policy: 'required' } as const;
  const requirement = { ...JSON.parse(featureText).requirements[0],
    allocation: { formalZ3Mr: true, shiftLeftTarget: 'pbt', systemVerification: ['contract'] } };
  const formal = withFeature(snapshot, { requirements: [requirement], formalTargets: [target] });
  const first = approval(formal, 'gate1', 1);
  expect(both(formal, first).validity).toBe('valid');
  expect(both(formal, { ...first, formalTargets: [] }).issues).toEqual([{ code: 'policy_snapshot_mismatch' }]);
  const critical = withFeature(formal, { tailoring: 'formal-critical' });
  const mustAudit = approval(critical, 'gate1', 1);
  expect(both(critical, mustAudit).issues).toEqual([{ code: 'audit_missing' }]);
  expect(both(critical, { ...mustAudit, audit: audit(mustAudit.inputHashes) }).validity).toBe('valid');
  const downgraded = withFeature({ ...formal, decisions: [first] }, {
    formalTargets: [{ ...target, policy: 'diagnostic' }],
  });
  const next = approval(downgraded, 'gate1', 2);
  expect(both(downgraded, next).issues).toStrictEqual([{ code: 'policy_review_required', id: first.id }]);
  const complete = withFeature({ ...formal, decisions: [first] }, {
    formalModel: { functions: { total: { requirements: ['REQ-a'] } } },
    designModes: [{ mode: 'formal-z3-mr', id: target.modelId, requirements: ['REQ-a'], risks: ['RISK-REQ-a'] }],
  });
  expect(reviewGate(complete, now, 'gate2').proof).toEqual({ status: 'disconnected' });
  for (const status of ['incomplete', 'disconnected', 'not_required'] as const) {
    const input = { ...complete, proof: { status } };
    const proposed = approval(input, 'gate2', 2);
    expect(both(input, proposed).issues).toStrictEqual([{ code: 'proof_required' }]);
  }
  const proof = { status: 'valid', digest: hash('valid') } as const;
  const ready = { ...complete, proof };
  const design = approval(ready, 'gate2', 2);
  expect(both(ready, design).validity).toBe('valid');
  const { proof: omitted, ...noProof } = design;
  expect(omitted).toStrictEqual(proof);
  expect(both(ready, noProof).issues).toStrictEqual([{ code: 'proof_changed' }]);
  expect(both({ ...ready, proof: { ...proof, digest: hash('new') } }, design).issues)
    .toStrictEqual([{ code: 'proof_changed' }]);
});

test('detects method changes, restores prior scope after stale approvals and supports reapproval', () => {
  const { g1, g2, pair } = chain();
  const git = { ...pair, watch: { ...snapshot.watch, environment: { kind: 'unborn' as const } } };
  expect(evaluateGateDecisions(git, now).gate2.issues).toEqual([{ code: 'baseline_changed' }]);
  const confirmed = approval(git, 'gate2', 3);
  expect(confirmed.baseline).toMatchObject({ previousPaths: plan.watchPaths, method: 'git' });
  expect(both(git, confirmed).validity).toBe('valid');
  const legacy = { ...g2, baseline: { digest: 'legacy' } };
  expect(evaluateGateDecisions({ ...pair, decisions: [g1, legacy] }, now).gate2.issues)
    .toStrictEqual([{ code: 'paths_unknown' }]);
  const narrowed = withFeature(pair, { watchPaths: ['other/**'] });
  const reviewed = reviewGate(narrowed, now, 'gate1+2');
  expect(reviewed.watch).toMatchObject({
    matches: ['src/order.ts'], baseline: { currentPaths: ['other/**'], previousPaths: ['src/**'] },
  });
  const newRecord = approval(narrowed, 'gate1+2', 4);
  const changed = {
    ...narrowed, decisions: [newRecord, ...pair.decisions],
    watch: { ...snapshot.watch, files: [file('src/order.ts', 'edit')] },
  };
  expect(evaluateGateDecisions(changed, now)).toStrictEqual({
    gate1: { validity: 'valid', decision: newRecord, issues: [] },
    gate2: { validity: 'unverified', monitoring: { comparison: 'drift', definition: 'unchanged' }, decision: newRecord, issues: [{ code: 'baseline_changed' }] },
  });
  const unknown = { ...snapshot, watch: { ...snapshot.watch, environment: { kind: 'unknown' as const } } };
  expect(reviewGate(unknown, now, 'gate1').issues).toEqual([]);
  expect(reviewGate(unknown, now, 'gate1+2').issues).toEqual([{ code: 'environment_unknown' }]);
});

test('accepts a simultaneous individual decision with an explicit prerequisite and no required proof', () => {
  const { g1, g2 } = chain();
  const { proof: _, ...record } = g2;
  const design = { ...record, decidedAt: g1.decidedAt };
  for (const decisions of [[g1, design], [design, g1]]) {
    expect(evaluateGateDecisions({ ...snapshot, decisions }, now)).toStrictEqual({
      gate1: { validity: 'valid', decision: g1, issues: [] },
      gate2: { validity: 'valid', decision: design, issues: [], monitoring: monitored },
    });
  }
});

test('keeps a simultaneous rejection from authorizing either half of a combined decision', () => {
  const { combined } = chain();
  const rejection = { ...decision('gate2', 3), outcome: 'rejected' as const };
  const result = evaluateGateDecisions({ ...snapshot, decisions: [combined, rejection] }, now);
  expect(result.gate1).toStrictEqual({ validity: 'invalid', issues: [{ code: 'decision_conflict' }] });
  expect(result.gate2).toStrictEqual({ validity: 'invalid', issues: [{ code: 'decision_conflict' }] });
});

test('rejects another feature as a candidate and binds a first review to injected HEAD paths', () => {
  const { g1, combined } = chain();
  expect(evaluateGateCandidate(snapshot, now, { ...g1, feature: 'FEAT-other' }))
    .toStrictEqual({ validity: 'invalid', issues: [{ code: 'foreign_reference', id: 'FEAT-other' }] });
  const git: GateSnapshot = {
    ...snapshot, watch: { ...snapshot.watch, environment: { kind: 'git', source: 'HEAD', previousPaths: ['old/**'] } },
  };
  const initial = approval(git, 'gate1+2', 1);
  const changed = { ...git, watch: { ...git.watch, environment: { kind: 'unborn' as const } } };
  expect(evaluateGateCandidate(changed, now, initial).issues).toStrictEqual([{ code: 'baseline_changed' }]);
  expect(evaluateGateDecisions({ ...changed, decisions: [initial] }, now).gate2.validity).toBe('valid');
  expect(evaluateGateCandidate(git, now, combined).issues).toStrictEqual([{ code: 'baseline_changed' }]);
});

test('matches review scope with an external charter and detects later edits without changing plan freshness', () => {
  const { g1, planned } = chain();
  const charter = {
    ...file('qa/exploratory/run.md', '確認手順'),
    value: { schemaVersion: 1, feature: plan.featureId, id: 'SES-x', requirements: ['REQ-a'], risks: ['RISK-REQ-a'] },
  } as const;
  const input = withFeature({ ...planned, charters: [charter] }, {
    designModes: [{ mode: 'exploratory-sbtm', externalCharter: 'SES-x' }],
  });
  const reviewed = reviewGate(input, now, 'gate2');
  expect(reviewed.plan).toEqual(plan);
  expect(reviewed.design).toEqual(input.feature.design);
  expect(reviewGate(input, now, 'gate1').design).toBeUndefined();
  expect(reviewed.charters).toEqual([charter]);
  expect(reviewed.questions).toEqual([]);
  expect(reviewed.incompleteness).toEqual([]);
  expect(reviewed.audit).toBeUndefined();
  expect(reviewed.proof).toStrictEqual({ status: 'not_required' });
  expect(reviewed.prerequisiteDecisionId).toBe(g1.id);
  const approved = approval(input, 'gate2', 2);
  expect(both(input, approved).validity).toBe('valid');
  for (const change of [{ bytes: Buffer.from('確認手順。') }, { path: 'qa/exploratory/after.md' }]) {
    const changed = { ...input, charters: [{ ...charter, ...change }] };
    expect(both(changed, approved).issues).toStrictEqual([{ code: 'inputs_changed' }]);
  }
  expect(both({ ...input, charters: [] }, approved).issues)
    .toStrictEqual([{ code: 'undefined_reference', id: 'SES-x' }, { code: 'inputs_changed' }]);
});

test('applies the same plan requirements to a new and a stored approval from Tier 1', () => {
  const raw = {
    schemaVersion: 1, featureId: plan.featureId, title: '利用料', watchPaths: ['billing/**'],
    tailoring: 'light-brief',
    requirements: ['REQ-first', 'REQ-second'].map((id) => ({
      id, summary: '料金を計算する', risk: { impact: 5, probability: 1, probabilityRationale: '月次集計' },
    })),
    lightBrief: {
      requirements: ['REQ-first', 'REQ-second'], reason: '改定期間限定', deferredScope: '国外',
      alternativeVerification: '請求集計',
    },
  };
  function assess(rawPlan: unknown, ids?: string[], overrides: Partial<IncompletenessRecord> = {}) {
    const parsed = parsePlan(rawPlan);
    if (!parsed.ok) expect.fail(JSON.stringify(parsed.problems));
    const entry = { ...waiver, ...overrides, requirements: ids };
    const ledger = parseIncompleteness(JSON.parse(JSON.stringify(entry)));
    if (!ledger.ok) expect.fail(JSON.stringify(ledger.problems));
    const input = {
      ...snapshot,
      feature: { ...snapshot.feature, plan: parsed.value, bytes: Buffer.from(JSON.stringify(rawPlan)) },
      incompleteness: [{ ...file('qa/incompleteness/INC-waiver.yaml', JSON.stringify(entry)), value: ledger.value }],
    };
    const review = reviewGate(input, now, 'gate1');
    const result = both(input, approval(input, 'gate1', 1));
    expect(result.issues).toStrictEqual(review.issues);
    return result;
  }
  const ids = raw.lightBrief.requirements;
  const missing = ids.map((id) => ({ code: 'light_brief_waiver_missing', id }));
  expect(assess(raw, ids).validity).toBe('valid');
  expect(assess(raw).issues).toEqual(missing);
  expect(assess(raw, ['REQ-first']).issues).toEqual([missing[1]]);
  expect(assess(raw, ids, { status: 'proposed' }).issues).toEqual(missing);
  expect(assess(raw, ids, { scope: 'design' }).issues).toEqual(missing);
  expect(assess(raw, ids, { feature: 'FEAT-other' }).issues).toEqual(missing);
  expect(assess(raw, ids, { revisitAt: '2026-03-01' }).issues).toEqual([
    { code: 'revisit_at_due', id: waiver.id }, ...missing,
  ]);
  const ungrounded = { ...raw, requirements: raw.requirements.map((r) => ({
    ...r, risk: { impact: 5, probability: 1 },
  })) };
  expect(assess(ungrounded, ids).issues).toEqual(ids.map((id) => ({ code: 'probability_rationale_missing', id })));
});

test('reviews every tied approval without picking a guarantee or a watch scope by input order', () => {
  const { combined } = chain();
  const target = { modelId: 'MODEL-bill', functionId: 'total', requirements: ['REQ-a'], policy: 'required' } as const;
  const other = {
    ...combined, id: 'GATE12-other', formalTargets: [target],
    baseline: { method: 'raw', previousPaths: [], currentPaths: ['lib/**'], digest: hash('旧') } as const,
  };
  for (const decisions of [[combined, other], [other, combined]]) {
    const input = { ...snapshot, decisions, watch: {
      ...snapshot.watch, files: [file('lib/a', '料金'), file('src/b', '注文')],
    } };
    const review = reviewGate(input, now, 'gate1+2');
    expect(review.issues).toStrictEqual([{ code: 'policy_review_required', id: other.id }]);
    if (!review.watch?.ok) expect.fail('監視結果が必要です');
    expect(review.watch.matches).toStrictEqual(['lib/a', 'src/b']);
    expect(both(input, approval(input, 'gate1+2', 4)).validity).toBe('stale');
    const reviewed = withFeature(input, { policyReview: {
      previousDecisionId: other.id, reason: '変更', lostGuarantee: '一意性', alternativeVerification: '照合',
      mappings: [{ from: { modelId: target.modelId, functionId: target.functionId }, to: [] }],
    } });
    const next = approval(reviewed, 'gate1+2', 5);
    expect(both(reviewed, next).validity).toBe('valid');
    expect(next.baseline).toMatchObject({ previousPaths: ['lib/**', 'src/**'] });
    const unknown = { ...other, baseline: { digest: 'legacy' } };
    expect(reviewGate({ ...reviewed, decisions: [combined, unknown] }, now, 'gate1+2').watch)
      .toStrictEqual({ ok: false, reason: 'paths_unknown' });
  }
});

test('rejects an unexpected proof even when no formal verification was requested', () => {
  const proposal = approval(snapshot, 'gate1+2', 1);
  for (const proof of [
    { status: 'incomplete' }, { status: 'disconnected' }, { status: 'valid', digest: hash('違う') },
  ] as const) {
    expect(both(snapshot, { ...proposal, proof }).issues).toStrictEqual([{ code: 'proof_changed' }]);
  }
});

test('requires a combined candidate to be latest in both slots and prioritizes conflicts', () => {
  for (const gate of ['gate1', 'gate2'] as const) {
    const newer = decision(gate, 10);
    const input = { ...snapshot, decisions: [newer] };
    for (const outcome of ['approved', 'rejected'] as const) {
      for (const kind of [gate, 'gate1+2'] as const) {
        const candidate = { ...decision(kind, 5), outcome };
        expect(evaluateGateCandidate(input, now, candidate)).toStrictEqual({
          validity: 'invalid', issues: [{ code: 'decision_superseded' }],
        });
        expect(evaluateGateCandidate(input, now, { ...candidate, decidedAt: newer.decidedAt }))
          .toStrictEqual({ validity: 'invalid', issues: [{ code: 'decision_conflict' }] });
      }
    }
  }
});

test('distinguishes source drift, unknown monitoring and stale decision inputs', () => {
  const { together, combined } = chain();
  for (const [watch, monitoring, code] of [
    [{ ...snapshot.watch, files: [file('src/order.ts', '変更')] }, { comparison: 'drift', definition: 'unchanged' }, 'baseline_changed'],
    [{ ...snapshot.watch, environment: { kind: 'unknown' } }, { comparison: 'unknown', definition: 'unknown' }, 'environment_unknown'],
    [{ ...snapshot.watch, files: 'unavailable' }, { comparison: 'unknown', definition: 'unchanged' }, 'code_unavailable'],
    [{ ...snapshot.watch, environment: { kind: 'unborn' } }, { comparison: 'method_changed', definition: 'unchanged' }, 'baseline_changed'],
  ] as const) {
    const out = evaluateGateDecisions({ ...together, watch }, now);
    expect(out.gate1).toStrictEqual({ validity: 'valid', decision: combined, issues: [] });
    expect(out.gate2).toStrictEqual({
      validity: 'unverified', decision: combined, monitoring, issues: [{ code }],
    });
    const changed = evaluateGateDecisions({
      ...together, watch, project: { ...project, commonAssumptions: ['新'] },
    }, now);
    expect(changed.gate2).toStrictEqual({
      validity: 'stale', decision: combined, monitoring, issues: [{ code: 'inputs_changed' }, { code }],
    });
  }
});

test('does not let a stale narrowing erase the earlier paths on the next combined decision', () => {
  const broad = watched(['src/*.ts']);
  const first = approval(broad, 'gate1+2', 1);
  const narrow = { ...watched(['src/a.ts']), watch: {
    ...snapshot.watch, files: [file('src/a.ts', 'a'), file('src/b.ts', 'b')],
  } };
  const unsupported = approval(narrow, 'gate1+2', 2);
  const input = { ...narrow, decisions: [first] };
  expect(both(input, unsupported).monitoring).toStrictEqual({ comparison: 'match', definition: 'reconfirmation_required' });
  const gap = { ...narrow, decisions: [unsupported, first] };
  expect(reviewGate(gap, now, 'gate1+2').watch).toStrictEqual({ ok: false, reason: 'paths_unknown' });
  const recovery = { previousPaths: ['src/*.ts', 'src/a.ts'], reconfirmedDecisionIds: [unsupported.id] };
  const retry = { ...gap, watch: { ...gap.watch, recovery } };
  expect(reviewGate(retry, now, 'gate1+2').watch).toStrictEqual({
    ok: true, matches: ['src/a.ts', 'src/b.ts'], baseline: {
      ...recovery, currentPaths: ['src/a.ts'], method: 'raw',
      digest: hash(JSON.stringify({
        currentPaths: ['src/a.ts'], hashes: { 'src/a.ts': hash('a'), 'src/b.ts': hash('b') },
        method: 'raw', ...recovery,
      })),
    },
  });
  const fresh = approval(retry, 'gate1+2', 3);
  expect(both(retry, fresh)).toStrictEqual({ validity: 'valid', decision: fresh, issues: [], monitoring: monitored });
  expect(reviewGate({ ...gap, decisions: [first, fresh, unsupported] }, now, 'gate1+2').watch)
    .toMatchObject({ ok: true, matches: ['src/a.ts'] });
});

test('requires explicit recovery after a legacy approval, and rechecks Git to raw changes', () => {
  const { g1, g2 } = chain();
  const legacy = { ...g2, baseline: { commit: 'old' } };
  const rejected = { ...decision('gate2', 3), outcome: 'rejected' as const };
  const input = { ...snapshot, decisions: [g1, legacy, rejected] };
  expect(reviewGate(input, now, 'gate2').issues).toStrictEqual([{ code: 'paths_unknown' }]);
  const recovery = { previousPaths: ['old/**'], reconfirmedDecisionIds: [legacy.id] };
  const confirm = { ...input, watch: { ...input.watch, recovery, environment: { kind: 'unborn' as const } } };
  const result = approval(confirm, 'gate2', 4);
  expect(both(confirm, result)).toStrictEqual({ validity: 'valid', issues: [], decision: result, monitoring: monitored });
  expect(evaluateGateCandidate(input, now, result).issues).toStrictEqual([{ code: 'paths_unknown' }]);
  const decisions = [...input.decisions, result];
  const git = { ...input, decisions, watch: { ...input.watch, environment: { kind: 'unborn' as const } } };
  expect(evaluateGateDecisions(git, now).gate2).toStrictEqual({ validity: 'valid', issues: [], decision: result, monitoring: monitored });
  expect(evaluateGateDecisions({ ...input, decisions }, now).gate2).toStrictEqual({
    validity: 'unverified', decision: result, monitoring: { comparison: 'method_changed', definition: 'unchanged' },
    issues: [{ code: 'baseline_changed' }],
  });
});

test('reports a simultaneous plan conflict before supersession of the design half', () => {
  const input = { ...snapshot, decisions: [decision('gate1', 3), decision('gate2', 4)] };
  expect(evaluateGateCandidate(input, now, decision('gate1+2', 3))).toStrictEqual({
    validity: 'invalid', issues: [{ code: 'decision_conflict' }],
  });
});

function watched(paths: string[], formal?: 'required' | 'diagnostic', policyReview?: DecisionRecord['policyReview']) {
  const raw = JSON.parse(JSON.stringify({
    ...JSON.parse(featureText), watchPaths: paths, policyReview,
    ...(formal && {
      requirements: [{
        ...JSON.parse(featureText).requirements[0],
        allocation: { formalZ3Mr: true, shiftLeftTarget: 'pbt', systemVerification: ['contract'] },
      }],
      formalTargets: [{ modelId: 'MODEL-order', functionId: 'total', requirements: ['REQ-a'], policy: formal }],
      designModes: [{ mode: 'formal-z3-mr', id: 'MODEL-order', requirements: ['REQ-a'], risks: ['RISK-REQ-a'] }],
      formalModel: { functions: { total: { requirements: ['REQ-a'] } } },
    }),
  }));
  return {
    ...withFeature(snapshot, raw),
    proof: { status: 'valid', digest: hash('証明') },
    watch: { ...snapshot.watch, files: [file('src/a.ts', 'a'), file('src/b.ts', 'b'), file('src/c.ts', 'c')] },
  } satisfies GateSnapshot;
}

const downgrade = {
  alternativeVerification: '受入例を追加', lostGuarantee: '一意性',
  mappings: [], previousDecisionId: 'GATE12-1', reason: '入力範囲の変更',
};
const conflict = { validity: 'invalid', issues: [{ code: 'decision_conflict' }] };

test('keeps both obligations after either half of a combined approval conflicts', () => {
  const a = watched(['src/*.ts'], 'required');
  const first = approval(a, 'gate1+2', 1);
  const b = { ...watched(['src/a.ts'], 'diagnostic', downgrade), decisions: [first] };
  const second = approval(b, 'gate1+2', 2);
  expect(both(b, second).validity).toBe('valid');
  const c = watched(['src/a.ts'], 'diagnostic');
  for (const gate of ['gate1', 'gate2', 'gate1+2'] as const) {
    const other = { ...decision(gate, 8), decidedAt: second.decidedAt, outcome: 'rejected' as const };
    for (const decisions of [[first, second, other], [other, second, first]]) {
      const prior = { ...c, decisions };
      expect(evaluateGateDecisions(prior, now)).toStrictEqual({ gate1: conflict, gate2: conflict });
      const issue = { code: 'policy_review_required', id: first.id };
      const review = reviewGate(prior, now, 'gate1+2');
      expect(review.issues).toStrictEqual([issue]);
      if (!review.watch?.ok) expect.fail('監視結果が必要です');
      expect(review.watch.matches).toStrictEqual(allFiles);
      const next = approval(prior, 'gate1+2', 4);
      expect(both(prior, next).issues).toStrictEqual([issue]);
    }
  }
  const peer = { ...second, ...decision('gate2', 2), prerequisiteDecisionId: 'GATE1-unknown' };
  const approvalTie = { ...c, decisions: [peer, first, second] };
  expect(reviewGate(approvalTie, now, 'gate1').issues)
    .toStrictEqual([{ code: 'policy_review_required', id: first.id }]);
});

test('keeps the old policy after contradictory proof, while accepting a legitimate later edit', () => {
  const a = watched(['src/**'], 'required');
  const first = approval(a, 'gate1+2', 1);
  const b = { ...watched(['src/**'], 'diagnostic', downgrade), decisions: [first] };
  const second = approval(b, 'gate1+2', 2);
  const c = watched(['src/**'], 'diagnostic');
  for (const status of [undefined, 'incomplete', 'disconnected', 'not_required'] as const) {
    const item = { ...second, proof: status && { status } };
    const prior = { ...c, decisions: [item, first] };
    expect(reviewGate(prior, now, 'gate1+2').issues).toStrictEqual([{ code: 'policy_review_required', id: first.id }]);
    expect(both(prior, approval(prior, 'gate1+2', 3)).validity).toBe('stale');
  }
  const prior = { ...c, decisions: [first, second] };
  expect(evaluateGateDecisions(prior, now).gate1.issues).toStrictEqual([
    { code: 'policy_review_required', id: first.id }, { code: 'inputs_changed' }, { code: 'policy_snapshot_mismatch' },
  ]);
  expect(both(prior, approval(prior, 'gate1+2', 3)).validity).toBe('valid');
});

test('does not propagate isolated conflicts between individual slots', () => {
  const { g1, g2 } = chain();
  const design = { ...g2, decidedAt: g1.decidedAt };
  const denied = { ...g1, id: 'GATE1-other', outcome: 'rejected' as const };
  const at = (peer: DecisionRecord) =>
    evaluateGateDecisions({ ...snapshot, decisions: [g1, design, peer] }, now);
  expect(at(denied)).toMatchObject({
    gate1: conflict, gate2: { validity: 'stale', decision: design, issues: [{ code: 'prerequisite_changed' }] },
  });
  expect(at({ ...design, id: 'GATE2-other' })).toMatchObject({
    gate1: { validity: 'valid', decision: g1, issues: [] }, gate2: conflict,
  });
});

test('does not consume an outstanding recovery in a conflicting round', () => {
  const { g1, g2, planned } = chain();
  const old = { ...g2, baseline: { digest: 'legacy' } };
  const recovery = { previousPaths: ['lib/**'], reconfirmedDecisionIds: [old.id] };
  const input = { ...planned, watch: { ...snapshot.watch, recovery }, decisions: [old, g1] };
  const confirmed = approval(input, 'gate2', 3);
  const rejected = { ...decision('gate2', 4), decidedAt: confirmed.decidedAt, outcome: 'rejected' as const };
  for (const decisions of [[g1, old, confirmed, rejected], [rejected, confirmed, old, g1]]) {
    expect(reviewGate({ ...snapshot, decisions }, now, 'gate2').watch).toStrictEqual({ ok: false, reason: 'paths_unknown' });
  }
});

test('reports drift on the saved scope independently of definition changes and broken continuity', () => {
  const a = watched(['src/a.ts']);
  const first = approval(a, 'gate1+2', 1);
  const b = { ...watched(['src/b.ts']), decisions: [first] };
  const middle = approval(b, 'gate1+2', 2);
  const c = { ...watched(['src/c.ts']), decisions: [first, middle] };
  const last = approval(c, 'gate1+2', 3);
  const gap = { ...c, decisions: [first, last] };
  const unchanged = { comparison: 'match', definition: 'unchanged' };
  const definition = 'reconfirmation_required';
  expect(evaluateGateDecisions({ ...c, decisions: [last, middle, first] }, now).gate2)
    .toStrictEqual({ validity: 'valid', monitoring: unchanged, decision: last, issues: [] });
  expect(evaluateGateDecisions(gap, now).gate2)
    .toStrictEqual({ validity: 'unverified', monitoring: { comparison: 'match', definition },
      decision: last, issues: [{ code: 'baseline_changed' }] });
  const changed = { ...c.watch, files: [file('src/b.ts', 'changed'), file('src/c.ts', 'c')] };
  expect(evaluateGateDecisions({ ...gap, watch: changed }, now).gate2)
    .toStrictEqual({ validity: 'unverified', monitoring: { comparison: 'drift', definition },
      decision: last, issues: [{ code: 'baseline_changed' }] });
  const updated = { ...a, decisions: [last, first, middle] };
  for (const [files, comparison] of [[a.watch.files, 'match'], [changed.files, 'drift'], ['unavailable', 'unknown']] as const) {
    expect(evaluateGateDecisions({ ...updated, watch: { ...a.watch, files } }, now).gate2)
      .toStrictEqual({
        validity: 'stale', monitoring: { comparison, definition }, decision: last,
        issues: [{ code: 'inputs_changed' }, { code: comparison === 'unknown' ? 'code_unavailable' : 'baseline_changed' }],
      });
  }
  expect(reviewGate(gap, now, 'gate1+2').watch).toStrictEqual({ ok: false, reason: 'paths_unknown' });
  const recovery = { previousPaths: ['src/a.ts', 'src/b.ts', 'src/c.ts'], reconfirmedDecisionIds: [last.id] };
  const restored = { ...gap, watch: { ...c.watch, recovery } };
  expect(both(restored, approval(restored, 'gate1+2', 4)).validity).toBe('valid');
});

test('checks the optional prerequisite of a rejected design before filtering other features', () => {
  const { g1, combined } = chain();
  const foreign = { ...g1, id: 'GATE1-foreign', feature: 'FEAT-foreign' };
  const input = { ...snapshot, decisions: [g1, combined, foreign] };
  for (const [id, code] of [
    [g1.id, undefined], [foreign.id, 'foreign_reference'], ['GATE1-404', 'undefined_reference'],
    [combined.id, 'traceability_bypass'],
  ] as const) {
    const item = { ...decision('gate2', 4), outcome: 'rejected' as const, prerequisiteDecisionId: id };
    const issues = [{ code: 'rejected' }, ...(code ? [{ code, id }] : [])];
    expect(both(input, item)).toStrictEqual({ validity: 'invalid', decision: item, issues });
  }
});

test('supersedes the old candidate when only later decisions are in conflict', () => {
  const newer = [decision('gate1+2', 4), decision('gate1', 4)];
  for (const gate of ['gate1', 'gate2', 'gate1+2'] as const) {
    expect(evaluateGateCandidate({ ...snapshot, decisions: newer }, now, decision(gate, 3)))
      .toStrictEqual({ validity: 'invalid', issues: [{ code: 'decision_superseded' }] });
  }
});

test('prevents an unauthorized policy change from shrinking the next watch scope', () => {
  const first = approval(watched(['src/*.ts'], 'required'), 'gate1+2', 1);
  const input = { ...watched(['src/a.ts'], 'diagnostic'), decisions: [first] };
  const invalid = approval(input, 'gate1+2', 2);
  const next = { ...input, decisions: [first, invalid] };
  expect(reviewGate(next, now, 'gate1+2').watch)
    .toMatchObject({ ok: true, matches: ['src/a.ts', 'src/b.ts', 'src/c.ts'] });
});

test('distinguishes code availability from the candidate definition and the legacy method', () => {
  const { planned, g2 } = chain();
  const offline = { ...planned, watch: { ...planned.watch, files: 'unavailable' as const } };
  expect(both(offline, g2).monitoring).toStrictEqual({ comparison: 'unknown', definition: 'unchanged' });
  expect(both(planned, { ...g2, baseline: { digest: 'old' } }).monitoring)
    .toStrictEqual({ comparison: 'unknown', definition: 'unknown' });
});

test('keeps the review blocked until ambiguous past decision IDs are repaired', () => {
  const { g1, combined } = chain();
  const other = { ...g1, feature: 'FEAT-other' };
  const broken = { ...snapshot, decisions: [g1, other] };
  const duplicate = [{ code: 'duplicate_id', id: g1.id }];
  expect(reviewGate(broken, now, 'gate1').issues).toStrictEqual(duplicate);
  expect(both(broken, approval(broken, 'gate1', 3)).issues).toStrictEqual(duplicate);
  const unrelated = { ...snapshot, decisions: [other, { ...other, feature: 'FEAT-abroad' }] };
  expect(reviewGate(unrelated, now, 'gate1').issues).toStrictEqual([]);
  expect(both(unrelated, { ...combined, baseline: approval(snapshot, 'gate1+2', 3).baseline }).validity).toBe('valid');
});

test('binds approval evidence to the matching feature even when an unrelated input changes', () => {
  const original = watched(['src/*.ts'], 'required');
  const first = approval(original, 'gate1+2', 1);
  const narrow = watched(['src/a.ts'], 'diagnostic', downgrade);
  const current = withFeature({ ...narrow, decisions: [first] }, { tailoring: 'standard-e2e' });
  const second = approval(current, 'gate1+2', 2);
  expect(both(current, second).issues).toStrictEqual([{ code: 'audit_missing' }]);
  const valid = { ...second, audit: audit(second.inputHashes) };
  const prior = (item: DecisionRecord) => reviewGate({
    ...current, project: { ...project, commonAssumptions: ['変更'] }, decisions: [first, item],
  }, now, 'gate1+2');
  expect(prior(second).previousPlans).toStrictEqual([first, second]);
  expect(prior(second).watch).toMatchObject({ matches: ['src/a.ts', 'src/b.ts', 'src/c.ts'] });
  expect(prior(valid).previousPlans).toStrictEqual([valid]);
  expect(prior(valid).watch).toMatchObject({ matches: ['src/a.ts'] });
  const mismatch = { ...valid, formalTargets: first.formalTargets };
  expect(prior(mismatch).previousPlans).toStrictEqual([first, mismatch]);
});

test('requires a valid audit and proof before an individual design can narrow an earlier scope', () => {
  const first = approval(watched(['src/*.ts']), 'gate1+2', 1);
  const spec = { ...watched(['src/a.ts'], 'required'), decisions: [first] };
  const plan = approval(spec, 'gate1', 2);
  const input = { ...spec, decisions: [first, plan] };
  const design = approval(input, 'gate2', 3);
  const matches = (item: DecisionRecord) =>
    reviewGate({ ...input, decisions: [item, first, plan] }, now, 'gate2').watch;
  expect(matches(design)).toMatchObject({ matches: ['src/a.ts'] });
  for (const patch of [
    { prerequisiteDecisionId: 'GATE1-missing' }, { proof: undefined }, { proof: { status: 'incomplete' } },
    { audit: audit(first.inputHashes) }, { questions: ['Q-missing'] },
  ] as const) {
    expect(matches({ ...design, ...patch })).toMatchObject({ matches: ['src/a.ts', 'src/b.ts', 'src/c.ts'] });
  }
});

test('does not trust a design prerequisite with a mismatching gate, owner or spelling', () => {
  const { g1, g2, planned } = chain();
  const fake = { ...g1, gate: 'gate1+2' as const, baseline: g2.baseline };
  for (const record of [fake, { ...fake, feature: 'FEAT-other' }]) {
    expect(both({ ...snapshot, decisions: [record] }, g2).issues).toStrictEqual([
      { code: 'traceability_bypass', id: g1.id },
      ...(record.feature === plan.featureId ? [{ code: 'baseline_changed' }] : []),
      { code: 'prerequisite_changed' },
    ]);
  }
  const id = 'GATE1-case';
  const item = { ...g2, prerequisiteDecisionId: id, outcome: 'rejected' as const };
  expect(both({ ...planned, decisions: [{ ...g1, id: 'GATE1-Case' }] }, item).issues)
    .toStrictEqual([{ code: 'rejected' }, { code: 'undefined_reference', id }]);
  expect(both({ ...planned, decisions: [g1, { ...g1, feature: 'FEAT-other' }] }, { ...item, prerequisiteDecisionId: g1.id }).issues)
    .toStrictEqual([{ code: 'rejected' }, { code: 'duplicate_id', id: g1.id }]);
});

test('uses the saved proof requirement after an ordinary change to the current design', () => {
  const broad = approval(watched(['src/*.ts']), 'gate1+2', 1);
  const narrow = { ...watched(['src/a.ts']), decisions: [broad] };
  const confirmed = approval(narrow, 'gate1+2', 2);
  const later = watched(['elsewhere/**'], 'required');
  const matches = (decisions: DecisionRecord[]) =>
    reviewGate({ ...later, decisions: [broad, ...decisions] }, now, 'gate1+2').watch;
  expect(matches([confirmed])).toMatchObject({ ok: true, matches: ['src/a.ts'] });
  expect(matches([{ ...confirmed, proof: later.proof }]))
    .toMatchObject({ ok: true, matches: ['src/a.ts', 'src/b.ts', 'src/c.ts'] });
  const formal = { ...watched(['src/a.ts'], 'required'), decisions: [broad] };
  const first = approval(formal, 'gate1', 2);
  const design = approval({ ...formal, decisions: [broad, first] }, 'gate2', 3);
  const changed = { ...watched(['elsewhere/**']), decisions: [broad, first, design] };
  expect(reviewGate(changed, now, 'gate2').watch).toMatchObject({ ok: true, matches: ['src/a.ts'] });
  const recordedTargets = { ...design, formalTargets: first.formalTargets };
  expect(reviewGate({ ...changed, decisions: [broad, first, recordedTargets] }, now, 'gate2').watch)
    .toMatchObject({ ok: true, matches: ['src/a.ts'] });
});

test('does not apply an individual narrowing if its prerequisite was already superseded', () => {
  const broad = approval(watched(['src/*.ts']), 'gate1+2', 1);
  const narrow = { ...watched(['src/a.ts']), decisions: [broad] };
  const first = approval(narrow, 'gate1', 2);
  const latest = approval(narrow, 'gate1', 3);
  const prior = { ...narrow, decisions: [broad, first, latest] };
  const design = approval(prior, 'gate2', 4);
  const matches = (record: DecisionRecord) =>
    reviewGate({ ...prior, decisions: [...prior.decisions, record] }, now, 'gate2').watch;
  expect(matches(design)).toMatchObject({ matches: ['src/a.ts'] });
  expect(matches({ ...design, prerequisiteDecisionId: first.id }))
    .toMatchObject({ matches: ['src/a.ts', 'src/b.ts', 'src/c.ts'] });
  expect(matches({ ...design, formalTargets: [{ modelId: 'MODEL-past', functionId: 'old', requirements: ['REQ-a'], policy: 'required' }] }))
    .toMatchObject({ matches: ['src/a.ts'] });
});

test('rejects an ambiguous prerequisite among foreign decisions without selecting an owner', () => {
  const id = 'GATE1-unknown';
  const item = { ...decision('gate2', 3), outcome: 'rejected' as const, prerequisiteDecisionId: id };
  const decisions = ['FEAT-left', 'FEAT-right'].map((feature) => ({ ...decision('gate1', 1), id, feature }));
  expect(both({ ...snapshot, decisions }, item).issues)
    .toStrictEqual([{ code: 'rejected' }, { code: 'duplicate_id', id }]);
});

test('does not report an audit mismatch twice after both the audit and the source change', () => {
  const { g1 } = chain();
  const invalid = { ...audit({}), unresolvedFindings: { P0: 1, P1: 0, minor: 0 } };
  const updated = { ...snapshot, project: { ...project, commonAssumptions: [] } };
  expect(both(updated, { ...g1, audit: invalid }).issues).toStrictEqual([
    { code: 'audit_inputs_changed' }, { code: 'audit_findings' }, { code: 'inputs_changed' },
  ]);
});

test('lists tied obligations in the same order and prevents ambiguous scopes from replacing them', () => {
  const old = approval(watched(['src/*.ts']), 'gate1+2', 1);
  const a = { ...old, id: 'GATE12-a' };
  const b = { ...old, id: 'GATE12-b' };
  const c = { ...old, id: 'GATE12-c' };
  const current = watched(['src/a.ts']);
  for (const decisions of [[c, b, a], [b, a, c]]) {
    expect(reviewGate({ ...current, decisions }, now, 'gate1').previousPlans).toStrictEqual([a, b, c]);
  }
  const next = approval({ ...current, decisions: [a] }, 'gate1+2', 2);
  const copies = [next, { ...a, feature: 'FEAT-elsewhere' }, a];
  expect(reviewGate({ ...current, decisions: copies }, now, 'gate1+2').watch)
    .toMatchObject({ ok: true, matches: ['src/a.ts', 'src/b.ts', 'src/c.ts'] });
  const denied = { ...decision('gate2', 5), outcome: 'rejected' as const };
  expect(both({ ...current, decisions: copies }, denied).issues)
    .toStrictEqual([{ code: 'rejected' }, { code: 'duplicate_id', id: a.id }]);
});

test('checks each reference independently of other duplicate decision IDs', () => {
  const { g1 } = chain();
  const other = { ...g1, id: 'GATE1-2' };
  const decisions = [other, g1, { ...other, feature: 'FEAT-left' }, { ...g1, feature: 'FEAT-right' }];
  const rejected = { ...decision('gate2', 5), outcome: 'rejected' as const };
  const reports = [{ code: 'rejected' }, { code: 'duplicate_id', id: g1.id }, { code: 'duplicate_id', id: other.id }];
  const reject = (id: string) => both({ ...snapshot, decisions }, { ...rejected, prerequisiteDecisionId: id }).issues;
  expect(reject(other.id)).toStrictEqual(reports);
  expect(reject('GATE1-missing')).toStrictEqual([...reports, { code: 'undefined_reference', id: 'GATE1-missing' }]);
});

function reviewedPaths(input: GateSnapshot, gate: GateKind = 'gate1+2') {
  const watch = reviewGate(input, now, gate).watch;
  if (!watch?.ok) expect.fail(JSON.stringify(watch));
  return watch;
}

const allFiles = ['src/a.ts', 'src/b.ts', 'src/c.ts'];

test.each(['gate1', 'gate1+2'] as const)('keeps the original %s guarantee after a byte-identical move', (gate) => {
  const original = approval(watched(['src/**'], 'required'), gate, 1);
  const changed = { ...watched(['src/a.ts'], 'diagnostic'), decisions: [original] };
  const forged = { ...approval(changed, gate, 2), policyReview: { ...downgrade, previousDecisionId: original.id } };
  const expected = [{ code: 'policy_review_required', id: original.id }];
  for (const path of [changed.feature.path, 'qa/features/moved.yaml']) {
    const input = { ...changed, feature: { ...changed.feature, path }, decisions: [original, forged] };
    expect(reviewGate(input, now, gate).issues).toStrictEqual(expected);
    expect(both(input, approval(input, gate, 3)).issues).toStrictEqual(expected);
    if (gate === 'gate1+2') expect(reviewedPaths(input).matches).toStrictEqual(allFiles);
  }
  const legitimate = { ...watched(['src/a.ts'], 'diagnostic', forged.policyReview), decisions: [original] };
  const valid = approval(legitimate, gate, 2);
  const moved = { ...legitimate, feature: { ...legitimate.feature, path: 'qa/features/moved.yaml' } };
  expect(both(moved, valid).issues).toStrictEqual([{ code: 'inputs_changed' }]);
  expect(reviewGate({ ...moved, decisions: [valid, original] }, now, gate).previousPlans).toStrictEqual([valid]);
});

test.each(['gate1', 'gate1+2'] as const)('requires every mandatory %s key and exactly one feature when replaying history', (gate) => {
  const a = approval(watched(['src/**'], 'required'), gate, 1);
  const b = { ...watched(['src/a.ts'], 'diagnostic', { ...downgrade, previousDecisionId: a.id }), decisions: [a] };
  const authorized = approval(b, gate, 2);
  const hashes = authorized.inputHashes;
  const suffix = gate === 'gate1' ? '#plan' : '';
  const featureKey = b.feature.path + suffix;
  const current = watched(['src/a.ts'], 'diagnostic');
  const review = (inputHashes: DecisionRecord['inputHashes']) =>
    reviewGate({ ...current, decisions: [a, { ...authorized, inputHashes }] }, now, gate);
  expect(review(hashes).issues).toStrictEqual([]);
  const missing = (key: string) => Object.fromEntries(Object.entries(hashes).filter(([name]) => name !== key));
  const digest = hashes[featureKey]!;
  for (const inputHashes of [
    {}, ...Object.keys(hashes).map(missing),
    { ...hashes, ['qa/features/other.yaml' + suffix]: digest },
    { ...hashes, 'qa/project.yaml#allowedEnvironments': digest },
    { ...hashes, 'qa/decisions/GATE12-2.yaml': digest },
    { ...hashes, 'qa/incompleteness/readme.txt': digest },
    { ...hashes, 'qa/questions/other.yaml': digest },
    { ...hashes, 'qa/questions/Q-other.yaml#plan': digest },
    { ...hashes, 'qa/defects/BUG-other.yaml': digest },
    { ...hashes, 'qa/incompleteness/other.yaml': digest },
    { ...hashes, 'qa/other.yaml': digest },
    { ...missing(featureKey), ['qa/questions/not-a-feature.yaml' + suffix]: digest },
    { ...missing(featureKey), ['qa/features/other.txt' + suffix]: digest },
    { ...missing(featureKey), ['qa/features/../questions/Q-a.yaml' + suffix]: digest },
    { ...missing(featureKey), ['qa/features//order.yaml' + suffix]: digest },
    { ...missing(featureKey), [gate === 'gate1' ? b.feature.path : b.feature.path + '#plan']: digest },
  ]) {
    expect(() => review(inputHashes)).not.toThrow();
    expect(review(inputHashes).issues).toStrictEqual([{ code: 'policy_review_required', id: a.id }]);
  }
});

test('uses the prerequisite policy even when the design file has since changed', () => {
  const broad = approval(watched(['src/**']), 'gate1+2', 1);
  for (const formal of [undefined, 'required'] as const) {
    const input = { ...watched(['src/a.ts'], formal), decisions: [broad] };
    const first = approval(input, 'gate1', 2);
    const planned = { ...input, decisions: [first, broad] };
    const design = approval(planned, 'gate2', 3);
    const changed = withFeature(input, { title: '別の題名' });
    const paths = (record: DecisionRecord) => reviewedPaths({ ...changed, decisions: [record, first, broad] }, 'gate2').matches;
    expect(paths(design)).toStrictEqual(['src/a.ts']);
    for (const proof of formal ? [undefined, { status: 'not_required' } as const] : [input.proof]) {
      expect(paths({ ...design, proof })).toStrictEqual(allFiles);
    }
    for (const key of Object.keys(design.inputHashes)) {
      const hashes = { ...design.inputHashes };
      delete hashes[key];
      expect(paths({ ...design, inputHashes: hashes })).toStrictEqual(allFiles);
    }
  }
});

test('retains both Git scopes until an initial approval actually succeeds', () => {
  const input = watched(['src/a.ts']);
  const repo = (previousPaths: string[] | 'new' | 'unknown') => ({
    ...input.watch, environment: { kind: 'git', source: 'HEAD', previousPaths } as const,
  });
  const a = approval({ ...input, watch: repo(['src/b.ts']) }, 'gate1+2', 1);
  const failed = { ...a, audit: { ...audit(a.inputHashes), unresolvedFindings: { P0: 1, P1: 0, minor: 0 } } };
  for (const decisions of [[a, { ...decision('gate2', 1), outcome: 'rejected' as const }], [failed]]) {
    const retry = { ...input, decisions, watch: repo(['src/c.ts']) };
    expect(reviewedPaths(retry).matches).toStrictEqual(allFiles);
    expect(reviewedPaths({ ...retry, watch: repo('new') }).matches).toStrictEqual(['src/a.ts', 'src/b.ts']);
    for (const paths of ['unknown', []] as const) {
      const unknown = { ...retry, watch: repo(paths === 'unknown' ? paths : []) };
      expect(reviewGate(unknown, now, 'gate1+2').watch).toStrictEqual({ ok: false, reason: 'paths_unknown' });
      expect(evaluateGateCandidate(unknown, now, approval(retry, 'gate1+2', 2)).issues)
        .toStrictEqual([{ code: 'paths_unknown' }]);
    }
    const confirmed = approval(retry, 'gate1+2', 2);
    expect(both(retry, confirmed).validity).toBe('valid');
    const restored = { ...retry, decisions: [...decisions, confirmed], watch: repo('unknown') };
    expect(reviewedPaths(restored).matches).toStrictEqual(['src/a.ts']);
  }
});

test('does not discard the recovered scope if the recovery itself conflicts', () => {
  const input = watched(['src/a.ts']);
  const old = { ...approval(input, 'gate1+2', 1), baseline: { commit: 'legacy' } };
  const recovery = { previousPaths: ['src/**'], reconfirmedDecisionIds: [old.id] };
  const base = { ...input, decisions: [old], watch: { ...input.watch, recovery } };
  const tied = approval(base, 'gate1+2', 2);
  const retry = { ...base, decisions: [old, tied, { ...decision('gate2', 2), outcome: 'rejected' as const }] };
  const attempt = (previousPaths: string[]) => reviewGate({
    ...retry, watch: { ...retry.watch, recovery: { ...recovery, previousPaths } },
  }, now, 'gate1+2').watch;
  expect(attempt(['src/a.ts'])).toStrictEqual({ ok: false, reason: 'paths_unknown' });
  expect(attempt(['src/**', 'src/a.ts'])).toMatchObject({ ok: true, matches: allFiles });
});

test('does not narrow monitoring based on a forbidden combination or contradictory recorded definition', () => {
  const broad = approval(watched(['src/**']), 'gate1+2', 1);
  const narrow = { ...watched(['src/a.ts']), decisions: [broad] };
  const medium = withFeature(narrow, {
    requirements: [{ ...JSON.parse(featureText).requirements[0], risk: { impact: 2, probability: 3 } }],
    lightBrief: { requirements: ['REQ-a'], reason: '既存', deferredScope: '負荷', alternativeVerification: '照合' },
  });
  const invalid = approval(medium, 'gate1+2', 2);
  expect(both(medium, invalid).issues).toStrictEqual([{ code: 'combined_not_allowed', id: plan.featureId }]);
  const after = { ...medium, decisions: [broad, invalid] };
  const individual = approval(after, 'gate1', 3);
  expect(both(after, individual).validity).toBe('valid');
  expect(reviewedPaths({ ...after, decisions: [individual, invalid, broad] }, 'gate2').matches).toStrictEqual(allFiles);
  const unrelated = approval({ ...watched(['src/c.ts']), decisions: [broad] }, 'gate1+2', 2);
  const conflicting = { ...approval(narrow, 'gate1+2', 2), baseline: unrelated.baseline };
  expect(both(narrow, conflicting).monitoring).toStrictEqual({ comparison: 'match', definition: 'reconfirmation_required' });
  expect(reviewedPaths({ ...narrow, decisions: [broad, conflicting] }).matches).toStrictEqual(allFiles);
});

test('checks design scope even with a proof and matching declared targets', () => {
  const a = approval(watched(['src/**'], 'required'), 'gate1+2', 1);
  const b = { ...watched(['src/a.ts'], 'diagnostic', downgrade), decisions: [a] };
  for (const change of [{ designModes: undefined, formalModel: undefined }, { formalModel: { functions: {} } }]) {
    const invalid = withFeature(b, change);
    const record = { ...approval(invalid, 'gate1+2', 2), proof: b.proof };
    const current = { ...invalid, decisions: [a, record] };
    expect(reviewGate(current, now, 'gate1').previousPlans).toStrictEqual([a, record]);
    expect(reviewedPaths(current).matches).toStrictEqual(allFiles);
  }
});

test('resolves historical references from every scope while screening the current plan only', () => {
  const a = approval(watched(['src/**'], 'required'), 'gate1+2', 1);
  const q = { ...question, scope: 'design' as const };
  const b = { ...watched(['src/a.ts'], 'diagnostic', downgrade), decisions: [a],
    questions: [{ ...file('qa/questions/Q-answer.yaml', JSON.stringify(q)), value: q }] };
  const record = { ...approval(b, 'gate1+2', 2), questions: [q.id] };
  expect(both(b, record).validity).toBe('valid');
  const current = { ...watched(['src/a.ts'], 'diagnostic'), decisions: [a, record], questions: b.questions };
  const assess = (questions: GatePlanInput['questions']) => evaluateGatePlan({
    ...current.feature, gate: 'gate1', decisionHistory: current.decisions, nowMs: now, questions,
    incompleteness: [{ ...waiver, scope: 'design', revisitAt: '2025-01-01' }], charters: [],
  }).issues;
  expect(reviewGate(current, now, 'gate1').issues).toStrictEqual([]);
  expect(assess([q])).toStrictEqual([]);
  const open = { ...q, id: 'Q-open', status: 'open' as const };
  expect(assess([q, open, { ...open, feature: 'FEAT-other', scope: 'plan' }])).toStrictEqual([]);
  expect(assess([])).toStrictEqual([{ code: 'policy_review_required', id: a.id }]);
});

test('does not accept duplicate question and waiver identities without decision references', () => {
  const input = withFeature(snapshot, {
    requirements: [{ ...JSON.parse(featureText).requirements[0],
      risk: { impact: 5, probability: 1, probabilityRationale: '追跡' } }],
    lightBrief: { requirements: ['REQ-a'], reason: '既存', deferredScope: '負荷', alternativeVerification: '照合' },
  });
  const waivers = [{ ...waiver, requirements: ['REQ-a'] }, { ...waiver, id: 'INC-Waiver', status: 'closed' as const }];
  const questions = [question, { ...question, id: 'Q-Answer' }];
  const s = {
    ...input,
    questions: questions.map((value, i) => ({ ...file('qa/questions/Q-' + i + '.yaml', JSON.stringify(value)), value })),
    incompleteness: waivers.map((value, i) => ({ ...file('qa/incompleteness/INC-' + i + '.yaml', JSON.stringify(value)), value })),
  };
  const issues = [{ code: 'duplicate_id', id: 'Q-Answer' }, { code: 'duplicate_id', id: 'INC-Waiver' }];
  expect(reviewGate(s, now, 'gate1').issues).toStrictEqual(issues);
  expect(both(s, approval(s, 'gate1', 1)).issues).toStrictEqual(issues);
});

test('validates optional policy references and mappings on rejected plans and individual designs', () => {
  const { planned, g1, g2 } = chain();
  const from = { modelId: 'MODEL-order', functionId: 'total' };
  const rejected = { ...decision('gate1', 2), outcome: 'rejected' as const };
  for (const item of [g2, rejected]) {
    const base = item.outcome === 'rejected' ? [{ code: 'rejected' }] : [];
    const assess = (policyReview: DecisionRecord['policyReview']) => both(planned, { ...item, policyReview }).issues;
    expect(assess({ ...downgrade, previousDecisionId: 'GATE1-404' }))
      .toStrictEqual([...base, { code: 'undefined_reference', id: 'GATE1-404' }]);
    const review = { ...downgrade, previousDecisionId: g1.id };
    expect(assess({ ...review, mappings: [{ from, to: [from] }] }))
      .toStrictEqual([...base, { code: 'policy_mapping_invalid', id: 'MODEL-order/total' }]);
    expect(assess(review)).toStrictEqual(base);
  }
});

test('reports kind errors before looking up ambiguous prerequisite identities', () => {
  const { combined } = chain();
  const records = ['FEAT-other', 'FEAT-abroad'].map(feature => ({ ...combined, feature }));
  const rejected = { ...decision('gate2', 5), outcome: 'rejected' as const, prerequisiteDecisionId: combined.id };
  expect(both({ ...snapshot, decisions: records }, rejected).issues)
    .toStrictEqual([{ code: 'rejected' }, { code: 'traceability_bypass', id: combined.id }]);
});

test('returns a stable audit snapshot for each decision result', () => {
  const combined = approval(snapshot, 'gate1+2', 1);
  const observations = ['原文'];
  const evidence = { ...audit(combined.inputHashes), rationale: observations };
  const item = { ...combined, audit: evidence };
  const proposed = evaluateGateCandidate(snapshot, now, item);
  const stored = evaluateGateDecisions({ ...snapshot, decisions: [item] }, now);
  const prior = reviewGate({ ...snapshot, decisions: [item] }, now, 'gate1');
  observations[0] = '変更';
  expect(prior.previousPlans[0]?.audit).toStrictEqual({ ...audit(combined.inputHashes), rationale: ['原文'] });
  for (const result of [proposed, stored.gate1, stored.gate2]) {
    expect(result.validity).toBe('valid');
    expect(result.decision?.audit).toStrictEqual({ ...audit(combined.inputHashes), rationale: ['原文'] });
  }
});

test('preserves every diagnostic for a large list of references', () => {
  const { g1 } = chain();
  const ids = Array.from({ length: 130_000 }, (_, i) => 'Q-' + i);
  const references = () => evaluateGateCandidate(snapshot, now, { ...g1, questions: ids });
  expect(references).not.toThrow();
  const reports = references().issues;
  expect(reports).toStrictEqual(ids.map(id => ({ code: 'undefined_reference', id })));
});

test('compares recovered identities as a set while retaining the recorded digest order', () => {
  const input = watched(['src/a.ts']);
  const decisions = [1, 2].map(n => ({ ...approval(input, 'gate1+2', n), baseline: { commit: 'legacy' } }));
  const reconfirmedDecisionIds = ['GATE12-2', 'GATE12-1'];
  const recovery = { previousPaths: ['src/**'], reconfirmedDecisionIds };
  const retry = { ...input, decisions, watch: { ...input.watch, recovery } };
  const currentPaths = ['src/a.ts'];
  const digest = hash(JSON.stringify({ currentPaths,
    hashes: { 'src/a.ts': hash('a'), 'src/b.ts': hash('b'), 'src/c.ts': hash('c') },
    method: 'raw', ...recovery,
  }));
  const item = { ...approval(retry, 'gate1+2', 3), baseline: { ...recovery, currentPaths, method: 'raw' as const, digest } };
  expect(both(retry, item)).toStrictEqual({ decision: item, validity: 'valid', issues: [], monitoring: monitored });
  expect(reconfirmedDecisionIds).toStrictEqual(['GATE12-2', 'GATE12-1']);
});

test('distinguishes an unreadable recorded definition from an unreadable current plan', () => {
  const input = watched(['src/a.ts']);
  const record = approval(input, 'gate1+2', 1);
  const invalid = ['src/!(skip).ts'];
  const baseline = reviewedPaths(input).baseline;
  for (const patch of [{ currentPaths: invalid }, { previousPaths: invalid }]) {
    const item = { ...record, baseline: { ...baseline, ...patch } };
    expect(evaluateGateDecisions({ ...input, decisions: [item] }, now).gate2).toStrictEqual({
      decision: item, validity: 'unverified', issues: [{ code: 'paths_unknown' }],
      monitoring: { comparison: 'unknown', definition: 'reconfirmation_required' },
    });
  }
  for (const watchPaths of [[], invalid, ['src/main.ts', ...invalid]]) {
    const changed = watchPaths.length ? withFeature(input, { watchPaths }) : structuredClone(input);
    if (!watchPaths.length) Object.assign(changed.feature.plan, { watchPaths });
    const watch = { ...input.watch, files: [file('src/a.ts', '変更')] };
    const result = evaluateGateDecisions({ ...changed, watch, decisions: [record] }, now).gate2;
    expect(result.monitoring).toStrictEqual({ comparison: 'drift', definition: 'unknown' });
    expect(result.issues).toStrictEqual([
      ...(watchPaths.length ? [{ code: 'inputs_changed' }] : []), { code: 'paths_unknown' },
    ]);
  }
  const legacy = { ...record, baseline: { digest: 'legacy' } };
  expect(evaluateGateDecisions({ ...input, decisions: [legacy] }, now).gate2).toStrictEqual({
    decision: legacy, validity: 'unverified', issues: [{ code: 'paths_unknown' }],
    monitoring: { comparison: 'unknown', definition: 'unknown' },
  });
});

test('uses declared risk for historical design audits even with an inconsistent derived level', () => {
  const first = approval(watched(['src/**']), 'gate1+2', 1);
  const input = withFeature({ ...watched(['src/a.ts']), decisions: [first] }, {
    tailoring: 'exploratory-first', requirements: [{ ...JSON.parse(featureText).requirements[0],
      risk: { impact: 1, probability: 1, level: 'Medium' } }],
    designModes: [{ mode: 'exploratory-sbtm', id: 'SES-test', requirements: ['REQ-a'], risks: ['RISK-REQ-a'] }],
    exploratoryCharters: { 'SES-test': {} },
  });
  Object.assign(input.feature.plan.requirements[0]!.risk, { effectiveLevel: 'Low' });
  const plan = approval(input, 'gate1', 2);
  const planned = { ...input, decisions: [first, plan] };
  const design = approval(planned, 'gate2', 3);
  const matches = (record: DecisionRecord) => reviewedPaths({ ...input, decisions: [first, plan, record] }, 'gate2').matches;
  expect(both(planned, design).issues).toStrictEqual([{ code: 'audit_missing' }]);
  expect(matches(design)).toStrictEqual(allFiles);
  expect(matches({ ...design, audit: audit(design.inputHashes) })).toStrictEqual(['src/a.ts']);
});

test.each(['gate2', 'gate1+2'] as const)('checks the injected initial Git scope for %s even with an audit', (gate) => {
  const base = gate === 'gate2' ? chain().planned : snapshot;
  function git(previousPaths: 'new' | 'unknown' | string[]): GateSnapshot {
    return { ...base, watch: { ...base.watch, environment: { kind: 'git', source: 'HEAD', previousPaths } } };
  }
  const item = approval(git('new'), gate, 2);
  for (const record of [item, { ...item, audit: audit(item.inputHashes) }]) {
    expect(evaluateGateCandidate(git('new'), now, record).validity).toBe('valid');
    for (const [input, definition, code] of [
      [git('unknown'), 'unknown', 'paths_unknown'],
      [git([]), 'unknown', 'paths_unknown'],
      [git(['lib/**']), 'reconfirmation_required', 'baseline_changed'],
    ] as const) {
      expect(evaluateGateCandidate(input, now, record)).toStrictEqual({
        decision: record, validity: 'unverified', issues: [{ code }], monitoring: { comparison: 'match', definition },
      });
      expect(evaluateGateDecisions({ ...input, decisions: [...input.decisions, record] }, now).gate2.validity).toBe('valid');
    }
  }
});

test('does not transfer a scope through a design signed against incompatible plan inputs', () => {
  const broad = approval(watched(['src/**']), 'gate1+2', 1);
  const narrow = { ...watched(['src/a.ts']), decisions: [broad] };
  const first = approval(narrow, 'gate1', 2);
  const files = (plan: DecisionRecord, design: DecisionRecord) =>
    reviewedPaths({ ...narrow, decisions: [broad, plan, design, approval(narrow, 'gate1', 4)] }, 'gate2').matches;
  const design = approval({ ...narrow, decisions: [broad, first] }, 'gate2', 3);
  expect(files(first, design)).toStrictEqual(['src/a.ts']);
  for (const [key, value] of [
    ['qa/project.yaml#schemaVersion', '2'],
    ['qa/project.yaml#commonAssumptions', '変更'],
    ['qa/features/order.yaml#plan', '旧計画'],
    ['qa/questions/Q-other.yaml', '未反映'],
    ['qa/incompleteness/INC-other.yaml', '未反映'],
  ] as const) {
    const changed = { ...first, inputHashes: { ...first.inputHashes, [key]: hash(value) } };
    expect(files(changed, design)).toStrictEqual(allFiles);
  }
  const moved = { ...narrow, feature: { ...narrow.feature, path: 'qa/features/other.yaml' } };
  expect(files(approval(moved, 'gate1', 2), design)).toStrictEqual(allFiles);
  const changed = { ...narrow, project: { ...project, commonAssumptions: ['変更'] }, decisions: [broad, first] };
  const attempted = { ...design, inputHashes: reviewGate(changed, now, 'gate2').inputHashes };
  expect(both(changed, attempted).issues).toStrictEqual([{ code: 'prerequisite_changed' }]);
  expect(files(first, attempted)).toStrictEqual(allFiles);
});

test('only lets a historically answered question support a guarantee change', () => {
  const a = approval(watched(['src/**'], 'required'), 'gate1+2', 1);
  const b = { ...watched(['src/a.ts'], 'diagnostic', downgrade), decisions: [a] };
  const c = watched(['src/a.ts'], 'diagnostic');
  const open = {
    schemaVersion: 1, id: 'Q-check', feature: plan.featureId, scope: 'design', source: 'undefined_spec',
    question: '海外の扱い', status: 'open',
  } as const;
  const answered = { ...question, id: open.id, scope: open.scope };
  const source = (value: typeof open | typeof answered) => ({
    ...file('qa/questions/Q-check.yaml', JSON.stringify(value)), value,
  });
  for (const value of [open, answered]) {
    const previous = { ...b, questions: [source(value)] };
    const record = { ...approval(previous, 'gate1+2', 2), questions: [open.id] };
    const current = { ...c, questions: previous.questions, decisions: [a, record] };
    const expected = value.status === 'open' ? [{ code: 'policy_review_required', id: a.id }] : [];
    expect(reviewGate(current, now, 'gate1').issues).toStrictEqual(expected);
    expect(evaluateGatePlan({ ...current, gate: 'gate1', nowMs: now }).issues).toStrictEqual(expected);
    expect(both(current, approval(current, 'gate1', 3)).issues).toStrictEqual(expected);
    expect(reviewedPaths(current).matches).toStrictEqual(value.status === 'open' ? allFiles : ['src/a.ts']);
    const moved = { ...current, questions: [{ ...source(value), path: 'qa/questions/Q-moved.yaml' }] };
    expect(reviewGate(moved, now, 'gate1').issues).toStrictEqual(expected);
    expect(evaluateGatePlan({ ...moved, gate: 'gate1', nowMs: now }).issues).toStrictEqual(expected);
    expect(both(moved, approval(moved, 'gate1', 3)).issues).toStrictEqual(expected);
    expect(reviewedPaths(moved).matches).toStrictEqual(value.status === 'open' ? allFiles : ['src/a.ts']);
    const edited = { ...current, questions: [source(value.status === 'open' ? answered : open)] };
    expect(reviewGate(edited, now, 'gate1').issues).toStrictEqual([]);
  }
});

test('checks historical deadlines against the decision time, not the time of the next review', () => {
  const a = approval(watched(['src/**']), 'gate1+2', 1);
  const b = { ...watched(['src/a.ts']), decisions: [a] };
  for (const [revisitAt, expected] of [
    ['2026-03-01', allFiles], ['2026-03-01T00:00:00.002Z', allFiles], ['2026-03-01T00:00:00.0021Z', ['src/a.ts']],
  ] as const) {
    const value = { ...waiver, revisitAt };
    const entry = { ...file('qa/incompleteness/INC-waiver.yaml', JSON.stringify(value)), value };
    const prior = { ...b, incompleteness: [entry] };
    const record = approval(prior, 'gate1+2', 2);
    const current = { ...prior, decisions: [a, record] };
    expect(() => reviewGate(current, now + 1000, 'gate1+2')).not.toThrow();
    const result = reviewGate(current, now + 1000, 'gate1+2');
    expect(result.issues).toStrictEqual([{ code: 'revisit_at_due', id: value.id }]);
    if (!result.watch?.ok) expect.fail('監視結果が必要です');
    expect(result.watch.matches).toStrictEqual(expected);
    const moved = { ...current, incompleteness: [{ ...entry, path: 'qa/incompleteness/INC-moved.yaml' }] };
    expect(reviewedPaths(moved).matches).toStrictEqual(expected);
  }
});

test('keeps the broad scope when the decision inputs could not contain a required waiver', () => {
  const broad = approval(watched(['src/**']), 'gate1+2', 1);
  const narrow = { ...watched(['src/a.ts']), decisions: [broad] };
  const base = JSON.parse(featureText).requirements[0];
  const medium = withFeature(narrow, {
    requirements: [{ ...base, risk: { impact: 5, probability: 1, probabilityRationale: '追跡' } }],
    lightBrief: { requirements: ['REQ-a'], reason: '既存', deferredScope: '海外', alternativeVerification: '照合' },
  });
  const high = withFeature(narrow, {
    tailoring: 'exploratory-first', requirements: [{ ...base, risk: { impact: 5, probability: 5 } }],
    designModes: [{ mode: 'exploratory-sbtm', id: 'SES-test', requirements: ['REQ-a'], risks: ['RISK-REQ-a'] }],
    exploratoryCharters: { 'SES-test': {} }, defeaters: [{ id: 'DEF-old', requirements: ['REQ-a'], doubt: '取消' }],
  });
  for (const [input, value, missing] of [
    [medium, { ...waiver, requirements: ['REQ-a'] }, { code: 'light_brief_waiver_missing', id: 'REQ-a' }],
    [high, { ...waiver, scope: 'design', defeaters: ['DEF-old'] }, { code: 'defeater_unresolved', id: 'DEF-old' }],
  ] as const) {
    const entry = { ...file('qa/incompleteness/INC-waiver.yaml', JSON.stringify(value)), value };
    const covered = { ...input, incompleteness: [entry] };
    const first = approval(input, 'gate1', 2);
    const valid = approval(covered, 'gate1', 2);
    const design = approval({ ...covered, decisions: [broad, valid] }, 'gate2', 3);
    const hashes = reviewGate(input, now, 'gate2').inputHashes;
    const attempted = { ...design, inputHashes: hashes, audit: audit(hashes) };
    expect(both({ ...input, decisions: [broad, first] }, attempted).issues).toStrictEqual(
      input === medium ? [missing, { code: 'prerequisite_changed' }] : [missing],
    );
    const files = (plan: DecisionRecord, record: DecisionRecord) =>
      reviewedPaths({ ...covered, decisions: [broad, plan, record, approval(covered, 'gate1', 4)] }, 'gate2').matches;
    expect(files(first, attempted)).toStrictEqual(allFiles);
    expect(files(valid, { ...design, audit: audit(design.inputHashes) })).toStrictEqual(['src/a.ts']);
    const changed = { ...entry, bytes: Buffer.from(JSON.stringify(value) + ' ') };
    const edited = { ...covered, incompleteness: [changed] };
    const after = (plan: DecisionRecord, record: DecisionRecord) =>
      reviewedPaths({ ...edited, decisions: [broad, plan, record] }, 'gate2').matches;
    expect(after(valid, { ...design, audit: audit(design.inputHashes) })).toStrictEqual(['src/a.ts']);
    const formatted = { ...covered, feature: { ...covered.feature, bytes: Buffer.concat([covered.feature.bytes, Buffer.from(' ')]) } };
    const approved = { ...design, audit: audit(design.inputHashes) };
    expect(reviewedPaths({ ...formatted, decisions: [broad, valid, approved] }, 'gate2').matches).toStrictEqual(['src/a.ts']);
    if (input === high) {
      const planOnly = { ...input, incompleteness: [{ ...file(entry.path, JSON.stringify(waiver)), value: waiver }] };
      const g1 = approval(planOnly, 'gate1', 2);
      const g2 = approval({ ...planOnly, decisions: [broad, g1] }, 'gate2', 3);
      expect(after(g1, { ...g2, audit: audit(g2.inputHashes) })).toStrictEqual(allFiles);
    }
  }
});

test('checks unique identities globally only for artifacts used by this gate', () => {
  const checked = (value: IncompletenessRecord) =>
    ({ ...file('qa/incompleteness/' + value.id + '.yaml', JSON.stringify(value)), value });
  for (const patch of [{ scope: 'design' as const }, { feature: 'FEAT-other' }]) {
    const shadow = { ...waiver, id: 'INC-Waiver', ...patch };
    const input = { ...snapshot, incompleteness: [checked(waiver), checked(shadow)] };
    const issues = [{ code: 'duplicate_id', id: waiver.id }];
    expect(reviewGate(input, now, 'gate1').issues).toStrictEqual(issues);
    expect(both(input, approval(input, 'gate1', 1)).issues).toStrictEqual(issues);
    expect(evaluateGatePlan({ ...input, gate: 'gate1', nowMs: now }).issues).toStrictEqual(issues);
    const unrelated = { ...input, incompleteness: [checked(shadow), checked({ ...shadow, id: waiver.id })] };
    expect(reviewGate(unrelated, now, 'gate1').issues).toStrictEqual([]);
  }
});

test('resolves mapped targets from the plan for a design, and the rejected proposal for a plan', () => {
  const source = watched(['src/**'], 'required');
  const first = approval(source, 'gate1', 1);
  const input = { ...source, decisions: [first] };
  const from = { modelId: 'MODEL-order', functionId: 'total' };
  const review = { ...downgrade, previousDecisionId: first.id, mappings: [{ from, to: [from] }] };
  const design = { ...approval(input, 'gate2', 2), policyReview: review };
  expect(both(input, design).issues).toStrictEqual([]);
  const rejected = { ...decision('gate1', 2), formalTargets: [], outcome: 'rejected' as const, policyReview: review };
  expect(both(input, rejected).issues).toStrictEqual([
    { code: 'rejected' }, { code: 'policy_mapping_invalid', id: 'MODEL-order/total' },
  ]);
});

test('marks a malformed saved reconfirmation as unreadable, even if only one ID is invalid', () => {
  const input = watched(['src/a.ts']);
  const record = approval(input, 'gate1+2', 1);
  for (const ids of [['GATE2-old', 'GATE1-plan'], 'GATE12-old']) {
    const invalid = structuredClone(record);
    Object.assign(invalid.baseline!, { previousPaths: ['src/**'], reconfirmedDecisionIds: ids });
    const read = () => evaluateGateDecisions({ ...input, decisions: [invalid] }, now).gate2;
    expect(read).not.toThrow();
    expect(read().monitoring).toStrictEqual({ comparison: 'unknown', definition: 'unknown' });
    expect(read().issues).toStrictEqual([{ code: 'paths_unknown' }]);
  }
});

test('ignores an unrelated watch baseline in a plan-only decision', () => {
  const a = approval(watched(['src/**'], 'required'), 'gate1+2', 1);
  const b = { ...watched(['src/a.ts'], 'diagnostic', downgrade), decisions: [a] };
  const approved = { ...approval(b, 'gate1', 2), baseline: a.baseline };
  expect(both(b, approved).issues).toStrictEqual([]);
  expect(reviewGate({ ...b, decisions: [a, approved] }, now, 'gate1').previousPlans).toStrictEqual([approved]);
});

test('replays only sources proven to belong to the decision and the prerequisite scope', () => {
  const a = approval(watched(['src/**']), 'gate1+2', 1);
  const b = { ...watched(['src/a.ts']), decisions: [a] };
  const saved = approval(b, 'gate1', 2);
  const design = approval({ ...b, decisions: [a, saved] }, 'gate2', 3);
  for (const value of [question, { ...question, scope: 'design' as const }, { ...question, feature: 'FEAT-foreign' }]) {
    const source = { ...file('qa/questions/Q-answer.yaml', JSON.stringify(value)), value };
    const key = { [source.path]: hash(source.bytes) };
    const amended = { ...design, inputHashes: { ...design.inputHashes, ...key } };
    const input = { ...b, questions: [source] };
    const paths = (first: DecisionRecord, record: DecisionRecord) =>
      reviewedPaths({ ...input, decisions: [a, first, record] }, 'gate2').matches;
    expect(paths(saved, amended)).toStrictEqual(value.scope === 'design' ? ['src/a.ts'] : allFiles);
    const updated = { ...saved, inputHashes: { ...saved.inputHashes, ...key } };
    expect(paths(updated, amended)).toStrictEqual(value === question ? ['src/a.ts'] : allFiles);
    const priorPlans = () => reviewGate({ ...input, decisions: [a, updated] }, now, 'gate1').previousPlans;
    expect(priorPlans).not.toThrow();
    const prior = priorPlans();
    expect(prior).toStrictEqual(value === question ? [updated] : [a, updated]);
    if (value.scope === 'design') {
      const reference = { ...saved, questions: [value.id] };
      expect(both(input, reference).issues).toStrictEqual([]);
      expect(paths(reference, amended)).toStrictEqual(['src/a.ts']);
    }
    expect(paths(updated, design)).toStrictEqual(allFiles);
    const duplicate = { ...source, path: 'qa/questions/Q-second.yaml' };
    const history = { ...input, decisions: [a, updated, amended], questions: [source, duplicate] };
    expect(reviewedPaths(history, 'gate2').matches).toStrictEqual(value === question ? ['src/a.ts'] : allFiles);
    if (value === question) {
      expect(reviewGate(history, now, 'gate2').issues).toStrictEqual([
        { code: 'duplicate_id', id: question.id }, { code: 'gate1_required' },
      ]);
    }
  }
});

test('distinguishes a missing external session from a later edit to the session', () => {
  const a = approval(watched(['src/**']), 'gate1+2', 1);
  const b = withFeature({ ...watched(['src/a.ts']), decisions: [a] }, {
    designModes: [{ mode: 'exploratory-sbtm', externalCharter: 'SES-out' }],
  });
  const value = { schemaVersion: 1, id: 'SES-out', feature: plan.featureId, requirements: ['REQ-a'], risks: ['RISK-REQ-a'] } as const;
  const source = { ...file('qa/exploratory/SES-out.md', JSON.stringify(value)), value };
  const present = { ...b, charters: [source] };
  const complete = {
    ...present,
    questions: [{ ...file('qa/questions/Q-answer.yaml', JSON.stringify(question)), value: question }],
    incompleteness: [{ ...file('qa/incompleteness/INC-waiver.yaml', JSON.stringify(waiver)), value: waiver }],
  };
  const assess = () => evaluateGatePlan({ ...complete, gate: 'gate1+2', nowMs: now });
  expect(assess).not.toThrow();
  expect(assess().issues).toStrictEqual([]);
  const record = approval(present, 'gate1+2', 2);
  const paths = (item: DecisionRecord, charters: GateSnapshot['charters']) =>
    reviewedPaths({ ...b, decisions: [a, item], charters }).matches;
  expect(paths(record, [source])).toStrictEqual(['src/a.ts']);
  expect(paths(record, [])).toStrictEqual(['src/a.ts']);
  expect(paths(record, [{ ...source, bytes: Buffer.from(JSON.stringify(value) + ' ') }])).toStrictEqual(['src/a.ts']);
  expect(paths(approval(b, 'gate1+2', 2), [source])).toStrictEqual(allFiles);
  const undeclared = { ...value, id: 'SES-wrong' };
  const renamed = { ...file(source.path, JSON.stringify(undeclared)), value: undeclared };
  expect(paths({ ...record, inputHashes: { ...record.inputHashes, [source.path]: hash(renamed.bytes) } }, [renamed]))
    .toStrictEqual(allFiles);
  const foreign = { ...value, feature: 'FEAT-foreign' };
  const other = { ...file(source.path, JSON.stringify(foreign)), value: foreign };
  expect(paths({ ...record, inputHashes: { ...record.inputHashes, [other.path]: hash(other.bytes) } }, [other]))
    .toStrictEqual(allFiles);
  const first = approval(present, 'gate1', 2);
  const amended = { ...first, inputHashes: { ...first.inputHashes, [source.path]: hash(source.bytes) } };
  expect(reviewGate({ ...present, decisions: [a, amended] }, now, 'gate1').previousPlans).toStrictEqual([a, amended]);
});

test('keeps the plan-derived obligations of a design after a format-only change', () => {
  const broad = approval(watched(['src/**']), 'gate1+2', 1);
  const input = withFeature({ ...watched(['src/a.ts']), decisions: [broad] }, {
    tailoring: 'standard-e2e',
    designModes: [{ mode: 'structured-model', id: 'MODEL-test', requirements: ['REQ-a'], risks: ['RISK-REQ-a'] }],
    structuredModel: {},
  });
  const first = approval(input, 'gate1', 2);
  const planned = { ...input, decisions: [broad, first] };
  const design = approval(planned, 'gate2', 3);
  const approved = { ...design, audit: audit(design.inputHashes) };
  const other = approval({ ...watched(['src/c.ts']), decisions: [broad] }, 'gate1+2', 3);
  const mismatch = { ...approved, baseline: other.baseline };
  const formatted = { ...input, feature: { ...input.feature, bytes: Buffer.concat([input.feature.bytes, Buffer.from('\n')]) } };
  for (const current of [input, formatted, withFeature(input, { designModes: undefined, structuredModel: undefined })]) {
    const paths = (record: DecisionRecord) =>
      reviewedPaths({ ...current, decisions: [broad, first, record] }, 'gate2').matches;
    expect(paths(approved)).toStrictEqual(['src/a.ts']);
    expect(paths(design)).toStrictEqual(allFiles);
    expect(paths(mismatch)).toStrictEqual(allFiles);
  }
});

test.each(['gate1', 'gate1+2'] as const)('rejects invalid feature paths at every %s entry point', gate => {
  const input = { ...snapshot, feature: { ...snapshot.feature, path: 'qa/features/../order.yaml' } };
  const issues = [{ code: 'traceability_bypass', id: plan.featureId }];
  expect(reviewGate(input, now, gate).issues).toStrictEqual(issues);
  expect(evaluateGatePlan({ ...input, nowMs: now, gate }).issues).toStrictEqual(issues);
  expect(both(input, approval(input, gate, 1)).issues).toStrictEqual(issues);
});

test('keeps the old scope when required references outnumber recorded files', () => {
  const a = approval(watched(['src/**']), 'gate1+2', 1);
  const b = { ...watched(['src/a.ts']), decisions: [a] };
  const q = { ...file('qa/questions/Q-any.yaml', JSON.stringify(question)), value: question };
  const inc = { ...file('qa/incompleteness/INC-any.yaml', JSON.stringify(waiver)), value: waiver };
  const current = { ...b, questions: [q], incompleteness: [inc] };
  const record = approval(b, 'gate1+2', 2);
  const matches = (item: DecisionRecord) => reviewedPaths({ ...current, decisions: [a, item] }).matches;
  expect(matches(record)).toStrictEqual(['src/a.ts']);
  expect(matches({ ...record, questions: [question.id] })).toStrictEqual(allFiles);
  expect(matches({ ...record, incompleteness: [waiver.id] })).toStrictEqual(allFiles);
  const linked = approval(current, 'gate1+2', 2);
  expect(matches({ ...linked, questions: [question.id], incompleteness: [waiver.id] })).toStrictEqual(['src/a.ts']);
});

test('checks charter declarations only against a complete recorded set, including an empty one', () => {
  const a = approval(watched(['src/**']), 'gate1+2', 1);
  const ids = ['SES-a', 'SES-b'];
  const b = withFeature({ ...watched(['src/a.ts']), decisions: [a] }, {
    designModes: ids.map(externalCharter => ({ mode: 'exploratory-sbtm', externalCharter })),
  });
  const charters = ids.map(id => {
    const value = { schemaVersion: 1, id, feature: plan.featureId, requirements: ['REQ-a'], risks: ['RISK-REQ-a'] } as const;
    return { ...file('qa/exploratory/' + id + '.md', JSON.stringify(value)), value };
  });
  const current = { ...b, charters: charters.map(c => ({ ...c, bytes: Buffer.concat([c.bytes, Buffer.from(' ')]) })) };
  for (const count of [0, 1, 2]) {
    const record = approval({ ...b, charters: charters.slice(0, count) }, 'gate1+2', 2);
    const decisions = [a, record];
    expect(reviewedPaths({ ...b, charters, decisions }).matches).toStrictEqual(count === 2 ? ['src/a.ts'] : allFiles);
    expect(reviewedPaths({ ...current, decisions }).matches).toStrictEqual(count ? ['src/a.ts'] : allFiles);
  }
});

test('requires distinct matching inputs for explicit references even when counts agree', () => {
  const a = approval(watched(['src/**']), 'gate1+2', 1);
  const b = { ...watched(['src/a.ts']), decisions: [a] };
  const q = { ...file('qa/questions/Q-saved.yaml', JSON.stringify(question)), value: question };
  const inc = { ...file('qa/incompleteness/INC-saved.yaml', JSON.stringify(waiver)), value: waiver };
  const nextQ = { ...question, id: 'Q-new' };
  const nextInc = { ...waiver, id: 'INC-new' };
  const current = {
    ...b,
    questions: [q, { ...file('qa/questions/Q-extra.yaml', JSON.stringify(nextQ)), value: nextQ }],
    incompleteness: [inc, { ...file('qa/incompleteness/INC-extra.yaml', JSON.stringify(nextInc)), value: nextInc }],
  };
  const record = approval({ ...b, questions: [q], incompleteness: [inc] }, 'gate1+2', 2);
  const files = (item: DecisionRecord) => reviewedPaths({ ...current, decisions: [a, item] }).matches;
  expect(files({ ...record, questions: [nextQ.id] })).toStrictEqual(allFiles);
  expect(files({ ...record, incompleteness: [nextInc.id] })).toStrictEqual(allFiles);
  const removed = { ...record.inputHashes, [q.path]: hash('編集前の質問'), [inc.path]: hash('編集前の台帳') };
  expect(files({ ...record, inputHashes: removed, questions: [nextQ.id], incompleteness: [nextInc.id] }))
    .toStrictEqual(['src/a.ts']);
  expect(files({ ...record, inputHashes: removed, questions: [q.value.id, nextQ.id] })).toStrictEqual(allFiles);
  expect(files({ ...record, inputHashes: removed, incompleteness: [nextInc.id, inc.value.id] })).toStrictEqual(allFiles);
});

test('only accepts ledger inputs owned by the feature in the correct current and past scope', () => {
  const broad = approval(watched(['src/**']), 'gate1+2', 1);
  const input = { ...watched(['src/a.ts']), decisions: [broad] };
  const planned = approval(input, 'gate1', 2);
  const d = approval({ ...input, decisions: [broad, planned] }, 'gate2', 3);
  for (const value of [waiver, { ...waiver, scope: 'design' as const }, { ...waiver, feature: 'FEAT-other' }]) {
    const entry = { ...file('qa/incompleteness/INC-1.yaml', JSON.stringify(value)), value };
    const amended = (record: DecisionRecord) => ({
      ...record, inputHashes: { ...record.inputHashes, [entry.path]: hash(entry.bytes) },
    });
    const current = { ...input, incompleteness: [entry] };
    const paths = (p: DecisionRecord) =>
      reviewedPaths({ ...current, decisions: [broad, p, amended(d)] }, 'gate2').matches;
    expect(paths(planned)).toStrictEqual(value.scope === 'design' ? ['src/a.ts'] : allFiles);
    expect(paths(amended(planned))).toStrictEqual(value === waiver ? ['src/a.ts'] : allFiles);
    const joint = amended(approval(input, 'gate1+2', 2));
    const replay = () => reviewedPaths({ ...current, decisions: [broad, joint] });
    expect(replay).not.toThrow();
    expect(replay().matches).toStrictEqual(value.feature === plan.featureId ? ['src/a.ts'] : allFiles);
  }
});

test.each(['questions', 'incompleteness'] as const)('distinguishes current and recorded %s duplicates', kind => {
  const a = approval(watched(['src/**'], 'required'), 'gate1+2', 1);
  const b = { ...watched(['src/a.ts'], 'diagnostic', downgrade), decisions: [a] };
  const c = watched(['src/a.ts'], 'diagnostic');
  const value = { ...(kind === 'questions' ? question : waiver), scope: 'design' as const };
  const path = 'qa/' + kind + '/' + value.id;
  const source = { ...file(path + '.yaml', JSON.stringify(value)), value };
  const copy = { ...source, path: path + '-copy.yaml' };
  const other = { ...value, feature: 'FEAT-other' };
  const added = { ...file(copy.path, JSON.stringify(other)), value: other };
  const alias = { ...value, id: value.id.toUpperCase() };
  const second = { ...file(copy.path, JSON.stringify(alias)), value: alias };
  const bothFiles = [source, second];
  const collision = approval({ ...b, [kind]: bothFiles }, 'gate1+2', 2);
  const repeated = { ...b, [kind]: [source, copy] };
  const failed = approval(repeated, 'gate1+2', 2);
  expect(both(repeated, failed).issues).toStrictEqual([{ code: 'duplicate_id', id: value.id }]);
  const normal = approval({ ...b, [kind]: [source] }, 'gate1+2', 2);
  const required = [{ code: 'policy_review_required', id: a.id }];
  for (const [record, files, expected] of [
    [failed, [source], required], [failed, [], required], [collision, bothFiles, required], [normal, [source, added], []],
  ] as const) {
    const current = { ...c, [kind]: files, decisions: [a, record] };
    expect(reviewGate(current, now, 'gate1').issues).toStrictEqual(expected);
    expect(evaluateGatePlan({ ...current, nowMs: now, gate: 'gate1' }).issues).toStrictEqual(expected);
    expect(both(current, approval(current, 'gate1', 3)).issues).toStrictEqual(expected);
    expect(reviewedPaths(current).matches).toStrictEqual(expected.length ? allFiles : ['src/a.ts']);
  }
});

test('keeps the prior scope for a recorded multi-model plan even if the title changes later', () => {
  const a = approval(watched(['src/**'], 'required'), 'gate1+2', 1);
  const b = { ...watched(['src/a.ts'], 'required'), decisions: [a] };
  const targets = b.feature.plan.formalTargets!;
  const invalid = withFeature(b, { formalTargets: [...targets, { ...targets[0], modelId: 'MODEL-extra', functionId: 'amt' }] });
  const record = approval(invalid, 'gate1+2', 2);
  expect(both(invalid, record).issues).toStrictEqual([
    { code: 'multiple_formal_models', id: plan.featureId }, { code: 'formal_scope_mismatch', id: 'MODEL-extra/amt' },
  ]);
  for (const input of [invalid, withFeature(invalid, { title: '別の題名' })]) {
    expect(reviewedPaths({ ...input, decisions: [a, record] }).matches).toStrictEqual(allFiles);
  }
});

test('presents the same audit values used when selecting a prior approval', () => {
  const a = approval(watched(['src/**']), 'gate1+2', 1);
  const b = { ...watched(['src/a.ts']), decisions: [a] };
  const approved = approval(b, 'gate1+2', 2);
  let reads = 0;
  const attached = { ...audit(approved.inputHashes), unresolvedFindings: { get P0() { return reads++; }, P1: 0, minor: 1 } };
  const item = { ...approved, audit: attached };
  const result = reviewGate({ ...b, decisions: [a, item] }, now, 'gate1+2');
  expect(result.previousPlans.map(record => record.audit)).toStrictEqual([audit(approved.inputHashes)]);
  expect(result.watch).toMatchObject({ matches: ['src/a.ts'] });
});

test('keeps a retired external ID out of history even when its charter is no longer available', () => {
  const a = approval(watched(['src/**']), 'gate1+2', 1);
  const b = withFeature({ ...watched(['src/a.ts']), decisions: [a] }, {
    designModes: [{ mode: 'exploratory-sbtm', externalCharter: 'SES-old' }], retired: { sessions: ['SES-old'] },
  });
  const value = { schemaVersion: 1, id: 'SES-old', feature: plan.featureId, requirements: ['REQ-a'], risks: ['RISK-REQ-a'] } as const;
  const c = { ...file('qa/exploratory/old.md', JSON.stringify(value)), value };
  const record = approval({ ...b, charters: [c] }, 'gate1+2', 2);
  for (const charters of [[c], [], [{ ...c, bytes: Buffer.from(JSON.stringify(value) + ' ') }]]) {
    expect(reviewedPaths({ ...b, charters, decisions: [a, record] }).matches).toStrictEqual(allFiles);
  }
});

test('reports a broken reference in a recorded policy along with the changed snapshot', () => {
  const item = { ...approval(snapshot, 'gate1', 1), policyReview: downgrade };
  expect(both(snapshot, item).issues).toStrictEqual([
    { code: 'undefined_reference', id: downgrade.previousDecisionId }, { code: 'policy_snapshot_mismatch' },
  ]);
});

test('keeps separate immutable audit summaries for competing proposals', () => {
  const one = approval(snapshot, 'gate1', 1);
  const two = { ...one, id: 'GATE1-b' };
  const reasons = ['原本'];
  const first = { ...one, audit: { ...audit(one.inputHashes), rationale: reasons } };
  const second = { ...two, audit: { ...audit(two.inputHashes), rationale: ['別の監査'] } };
  const assess = () => reviewGate({ ...snapshot, decisions: [second, first] }, now, 'gate1');
  expect(assess).not.toThrow();
  const result = assess();
  reasons[0] = '変更';
  expect(result.previousPlans.map(p => p.audit?.rationale)).toStrictEqual([['原本'], ['別の監査']]);
});

test('can replay an initial combined decision with multiple distinct files of each scope', () => {
  const questions = [question, { ...question, id: 'Q-other', scope: 'design' as const }].map(value => ({
    ...file('qa/questions/' + value.id + '.yaml', JSON.stringify(value)), value,
  }));
  const incompleteness = [waiver, { ...waiver, id: 'INC-other', scope: 'design' as const }].map(value => ({
    ...file('qa/incompleteness/' + value.id + '.yaml', JSON.stringify(value)), value,
  }));
  const input = { ...snapshot, questions, incompleteness };
  const record = { ...approval(input, 'gate1+2', 1), questions: [question.id], incompleteness: [waiver.id] };
  const assess = () => both(input, record);
  expect(assess).not.toThrow();
  expect(assess().validity).toBe('valid');
  const next = { ...input, decisions: [record], watch: { ...input.watch,
    environment: { kind: 'git', source: 'HEAD', previousPaths: 'unknown' } as const } };
  expect(reviewedPaths(next).matches).toStrictEqual(['src/order.ts']);
});

test.each(['gate2', 'gate1+2'] as const)('keeps %s charter collisions after an edit, even with different casing', gate => {
  const a = approval(watched(['src/**']), 'gate1+2', 1);
  const value = { schemaVersion: 1, id: 'SES-out', feature: plan.featureId, requirements: ['REQ-a'], risks: ['RISK-REQ-a'] } as const;
  const c = { ...file('qa/exploratory/out.md', JSON.stringify(value)), value };
  const external = { mode: 'exploratory-sbtm', externalCharter: value.id };
  const inline = { mode: 'exploratory-sbtm', id: 'SES-OUT', requirements: value.requirements, risks: value.risks };
  for (const [fields, expected] of [
    [{ retired: { sessions: ['SES-other'] } }, ['src/a.ts']],
    [{ retired: { sessions: ['SES-OUT'] } }, allFiles],
    [{ designModes: [inline, external], exploratoryCharters: { 'SES-OUT': {} } }, allFiles],
  ] as const) {
    const b = withFeature({ ...watched(['src/a.ts']), decisions: [a], charters: [c] }, { designModes: [external], ...fields });
    const decisions = gate === 'gate2' ? [a, approval(b, 'gate1', 2)] : [a];
    const design = approval({ ...b, decisions }, gate, 3);
    for (const charters of [[c], [{ ...c, bytes: Buffer.from(JSON.stringify(value) + '\n') }], []]) {
      expect(reviewedPaths({ ...b, charters, decisions: [...decisions, design] }, gate).matches).toStrictEqual(expected);
    }
  }
});

test('never rereads an audit that was absent at the approval check', () => {
  const a = approval(watched(['src/**']), 'gate1+2', 1);
  const b = withFeature({ ...watched(['src/a.ts']), decisions: [a] }, {
    tailoring: 'standard-e2e',
    designModes: [{ mode: 'structured-model', id: 'MODEL-test', requirements: ['REQ-a'], risks: ['RISK-REQ-a'] }],
    structuredModel: {},
  });
  const record = approval(b, 'gate1+2', 2);
  function changingAudit() {
    let reads = 0;
    return { ...record, get audit() { return reads++ ? audit(record.inputHashes) : undefined; } };
  }
  expect(evaluateGateCandidate(b, now, changingAudit()).issues).toStrictEqual([{ code: 'audit_missing' }]);
  const input = { ...b, decisions: [a, changingAudit()] };
  const result = reviewGate(input, now, 'gate1+2');
  expect(result.previousPlans.map(p => p.id)).toStrictEqual([a.id, record.id]);
  expect(result.watch).toMatchObject({ matches: allFiles });
});

test('distinguishes equal IDs with different failures and different IDs with equal failures', () => {
  const { g1, g2 } = chain();
  const decisions = [
    g2, { ...g2, feature: 'FEAT-other' },
    { ...g1, feature: 'FEAT-left' }, { ...g1, feature: 'FEAT-right' },
  ];
  const input = { ...snapshot, decisions };
  const duplicate = { code: 'duplicate_id', id: g2.id };
  const wrongKind = { code: 'traceability_bypass', id: g2.id };
  const planWithInvalidRef = { ...plan, policyReview: { ...downgrade, previousDecisionId: g2.id } };
  const review = evaluateGatePlan({
    ...snapshot.feature, plan: planWithInvalidRef, gate: 'gate1', nowMs: now, decisionHistory: decisions,
    questions: [], incompleteness: [], charters: [],
  });
  expect(review.issues).toStrictEqual([duplicate, wrongKind]);
  const rejected = { ...decision('gate2', 3), outcome: 'rejected' as const };
  for (const [id, issue] of [[g2.id, wrongKind], [g1.id, { code: 'duplicate_id', id: g1.id }]] as const) {
    expect(both(input, { ...rejected, prerequisiteDecisionId: id }).issues)
      .toStrictEqual([{ code: 'rejected' }, duplicate, issue]);
  }
});

const externalMode = { mode: 'exploratory-sbtm', externalCharter: 'SES-out' } as const;
function session(requirement = 'REQ-a', risk = requirement, feature = plan.featureId, id = 'SES-out') {
  const value = { schemaVersion: 1, id, feature, requirements: [requirement], risks: ['RISK-' + risk] } as const;
  return { ...file('qa/exploratory/' + feature + '.md', JSON.stringify(value)), value };
}

test('keeps a contradictory charter from releasing the guarantee after the feature changes', () => {
  const a = approval(watched(['src/**'], 'required'), 'gate1+2', 1);
  const input = watched(['src/a.ts'], 'diagnostic', downgrade);
  const document = JSON.parse(Buffer.from(input.feature.bytes).toString());
  const b = withFeature({ ...input, decisions: [a] }, {
    requirements: [...document.requirements, { ...JSON.parse(featureText).requirements[0], id: 'REQ-b' }],
    designModes: [...document.designModes, externalMode],
  });
  for (const charter of [session(), session('REQ-a', 'REQ-b')]) {
    const valid = charter.value.risks[0] === 'RISK-REQ-a';
    const s = { ...b, charters: [charter] };
    const item = approval(s, 'gate1+2', 2);
    expect(both(s, item).issues).toStrictEqual(valid ? [] : [{ code: 'traceability_bypass', id: 'SES-out' }]);
    const next = withFeature({ ...s, decisions: [a, item] }, { policyReview: undefined });
    const expected = valid ? [] : [{ code: 'policy_review_required', id: a.id }];
    expect(reviewGate(next, now, 'gate1').issues).toStrictEqual(expected);
    expect(both(next, approval(next, 'gate1', 3)).issues).toStrictEqual(expected);
    expect(reviewedPaths(next).matches).toStrictEqual(valid ? ['src/a.ts'] : allFiles);
  }
});

test('checks recovered charter envelopes and retired requirements even after design reformatting', () => {
  const broad = approval(watched(['src/**']), 'gate1+2', 1);
  const b = withFeature({ ...watched(['src/a.ts']), decisions: [broad] }, {
    designModes: [externalMode], retired: { requirements: ['REQ-old'] },
  });
  const planned = { ...b, decisions: [broad, approval(b, 'gate1', 2)] };
  for (const [charter, expected] of [[session(), ['src/a.ts']], [session('REQ-a', 'REQ-other'), allFiles],
    [session('REQ-old'), allFiles], [session('REQ-absent'), allFiles]] as const) {
    const s = { ...planned, charters: [charter] };
    const item = approval(s, 'gate2', 3);
    const feature = { ...s.feature, bytes: Buffer.concat([s.feature.bytes, Buffer.from(' ')]) };
    expect(reviewedPaths({ ...s, feature, decisions: [...s.decisions, item] }, 'gate2').matches).toStrictEqual(expected);
    const retired = withFeature(s, { designModes: [], retired: { requirements: ['REQ-old'], sessions: ['SES-out'] } });
    expect(reviewedPaths({ ...retired, decisions: [...s.decisions, item] }, 'gate2').matches).toStrictEqual(expected);
  }
});

test('checks session ownership before selection without applying later collisions retroactively', () => {
  const broad = approval(watched(['src/**']), 'gate1+2', 1);
  const s = withFeature({ ...watched(['src/a.ts']), decisions: [broad], charters: [session()] }, { designModes: [externalMode] });
  const approved = approval(s, 'gate1+2', 2);
  const foreign = session('REQ-a', 'REQ-a', 'FEAT-other');
  for (const [charters, code] of [[[foreign], 'foreign_reference'], [[foreign, session()], 'duplicate_id'],
    [[session(), session('REQ-a', 'REQ-a', 'FEAT-other', 'SES-OUT')], 'duplicate_id']] as const) {
    const input = { ...s, charters };
    const expected = [{ code, id: 'SES-out' }];
    expect(reviewGate(input, now, 'gate1+2').issues).toStrictEqual(expected);
    expect(evaluateGatePlan({ ...input, gate: 'gate1+2', nowMs: now }).issues).toStrictEqual(expected);
    expect(both(input, approval(input, 'gate1+2', 2)).issues).toStrictEqual(expected);
    expect(reviewGate(input, now, 'gate1').issues).toStrictEqual([]);
    expect(reviewedPaths({ ...input, decisions: [broad, approved] }).matches).toStrictEqual(['src/a.ts']);
  }
});

test('does not accept a copied feature digest as a missing design waiver', () => {
  const a = approval(watched(['src/**']), 'gate1+2', 1);
  const b = withFeature({ ...watched(['src/a.ts']), decisions: [a] }, {
    tailoring: 'standard-e2e', structuredModel: {},
    designModes: [{ mode: 'structured-model', id: 'MODEL-test', requirements: ['REQ-a'], risks: ['RISK-REQ-a'] }],
    requirements: [{ ...JSON.parse(featureText).requirements[0], risk: { impact: 5, probability: 5 } }],
    defeaters: [{ id: 'DEF-a', requirements: ['REQ-a'], doubt: '取消' }],
  });
  const s = { ...b, decisions: [a, approval(b, 'gate1', 2)] };
  const record = approval(s, 'gate2', 3);
  const value = { ...waiver, scope: 'design' as const, defeaters: ['DEF-a'] };
  const valid = { ...s, incompleteness: [{ ...file('qa/incompleteness/INC-a.yaml', JSON.stringify(value)), value }] };
  for (const [digest, expected] of [[hash(b.feature.bytes), allFiles], [hash('旧台帳'), ['src/a.ts']]] as const) {
    const inputHashes = { ...record.inputHashes, 'qa/incompleteness/INC-fake.yaml': digest };
    const decisions = [...s.decisions, { ...record, inputHashes, audit: audit(inputHashes) }];
    expect(reviewedPaths({ ...valid, decisions }, 'gate2').matches).toStrictEqual(expected);
    expect(reviewedPaths(withFeature({ ...valid, decisions }, { title: '変更' }), 'gate2').matches).toStrictEqual(expected);
  }
});

test('rejects cross-kind digest reuse outside the recorded gate and invalid hash encodings', () => {
  const a = approval(watched(['src/**'], 'required'), 'gate1', 1);
  const s = { ...watched(['src/a.ts'], 'diagnostic', { ...downgrade, previousDecisionId: a.id }), decisions: [a] };
  const record = approval(s, 'gate1', 2);
  const q = { ...file('qa/questions/Q-d.yaml', '質問'), value: { ...question, scope: 'design' as const } };
  const inc = { ...file('qa/incompleteness/INC-d.yaml', '台帳'), value: { ...waiver, scope: 'design' as const } };
  const c = session();
  const assess = (key: string, digest: string) => {
    const item = { ...record, inputHashes: { ...record.inputHashes, [key]: digest } };
    return reviewGate({ ...s, questions: [q], incompleteness: [inc], charters: [c], decisions: [a, item] }, now, 'gate1')
      .previousPlans.map(d => d.id);
  };
  const blocked = [a.id, record.id];
  for (const bytes of [s.feature.bytes, q.bytes, c.bytes]) expect(assess(inc.path, hash(bytes))).toStrictEqual(blocked);
  expect(assess(q.path, hash(inc.bytes))).toStrictEqual(blocked);
  expect(assess(inc.path, hash('消失した版'))).toStrictEqual([record.id]);
  for (const key of [inc.path, 'qa/project.yaml#schemaVersion', s.feature.path + '#plan']) {
    expect(assess(key, 'bad')).toStrictEqual(blocked);
    // 文字列への暗黙変換で16進64桁に見えても、配列は識別値として使えない。
    const malformed = structuredClone(record);
    Object.assign(malformed.inputHashes, { [key]: [hash('旧版')] });
    const review = reviewGate({ ...s, decisions: [a, malformed] }, now, 'gate1');
    expect(review.previousPlans.map(item => item.id)).toStrictEqual(blocked);
  }
});

test('distinguishes raw file identities from normalized section hashes in history', () => {
  const broad = approval(watched(['src/**']), 'gate1+2', 1);
  const s = { ...watched(['src/a.ts']), decisions: [broad] };
  const saved = approval(s, 'gate1+2', 2);
  const c = session();
  const scope = (patch: Record<string, string>) => {
    const record = { ...saved, inputHashes: { ...saved.inputHashes, ...patch } };
    return reviewedPaths({ ...s, charters: [c], decisions: [broad, record] }).matches;
  };
  expect(scope({ [s.feature.path]: hash(c.bytes) })).toStrictEqual(allFiles);
  const paths = [s.feature.path, c.path, 'qa/questions/Q-any.yaml', 'qa/incompleteness/INC-any.yaml'];
  for (const [index, key] of paths.entries()) {
    for (const other of paths.slice(index + 1)) {
      expect(scope({ [key]: hash('旧版'), [other]: hash('旧版') })).toStrictEqual(allFiles);
    }
  }
  expect(scope({ 'qa/project.yaml#commonAssumptions': hash(c.bytes) })).toStrictEqual(['src/a.ts']);
  const g1 = approval(s, 'gate1', 2);
  const inputHashes = { ...g1.inputHashes, [s.feature.path + '#plan']: hash(c.bytes) };
  expect(reviewGate({ ...s, charters: [c], decisions: [broad, { ...g1, inputHashes }] }, now, 'gate1')
    .previousPlans.map(item => item.id)).toStrictEqual([g1.id]);
});

test('keeps feature-only checks when recorded waivers and charters cannot be recovered', () => {
  const a = approval(watched(['src/**']), 'gate1+2', 1);
  const base = { ...watched(['src/a.ts']), decisions: [a] };
  for (const [patch, expected] of [
    [{}, ['src/a.ts']], [{ tailoring: 'standard-e2e' }, allFiles],
    [{ retired: { sessions: ['SES-OUT'] } }, allFiles],
    [{ requirements: [{ ...JSON.parse(featureText).requirements[0], risk: { impact: 3, probability: 2 } }] }, allFiles],
  ] as const) {
    const b = withFeature(base, { designModes: [externalMode], ...patch });
    const record = approval(b, 'gate1+2', 2);
    const inputHashes = { ...record.inputHashes, 'qa/incompleteness/INC-old.yaml': hash('旧台帳'),
      'qa/exploratory/old.md': hash('旧チャーター') };
    expect(reviewedPaths({ ...b, decisions: [a, { ...record, inputHashes }] }).matches).toStrictEqual(expected);
  }
});

test('rejects duplicate, case-colliding and miscategorized inputs before binding their hashes', () => {
  const first = { ...file('qa/incompleteness/INC-one.yaml', '1'), value: waiver };
  const second = { ...file('qa/incompleteness/INC-two.yaml', '2'), value: { ...waiver, id: 'INC-two' } };
  const issues = [{ code: 'traceability_bypass', id: plan.featureId }];
  for (const path of [first.path, 'qa/incompleteness/INC-ONE.yaml', 'qa/questions/Q-fake.yaml']) {
    const s = { ...snapshot, incompleteness: [first, { ...second, path }] };
    for (const gate of ['gate1', 'gate1+2'] as const) {
      expect(reviewGate(s, now, gate).issues).toStrictEqual(issues);
      expect(evaluateGatePlan({ ...s, gate, nowMs: now }).issues).toStrictEqual(issues);
      expect(both(s, approval(s, gate, 1)).issues).toStrictEqual(issues);
    }
  }
});

test('rejects paths from the wrong category even when the path alone is a valid gate input', () => {
  const expected = [{ code: 'traceability_bypass', id: plan.featureId }];
  const path = 'qa/questions/Q-fake.yaml';
  const q = { ...file('qa/exploratory/q.md', JSON.stringify(question)), value: question };
  const c = { ...session(), path };
  const feature = { ...snapshot.feature, path };
  for (const s of [{ ...snapshot, feature }, { ...snapshot, questions: [q] },
    withFeature({ ...snapshot, charters: [c] }, { designModes: [externalMode] })]) {
    const review = reviewGate(s, now, 'gate1+2');
    expect(review.issues).toStrictEqual(expected);
    expect(review.inputHashes).toStrictEqual({});
    expect(both(s, approval(s, 'gate1+2', 1)).issues).toStrictEqual(expected);
  }
});

test('keeps recorded collisions and unrecognized inputs from shrinking the monitored scope', () => {
  const a = approval(watched(['src/**']), 'gate1+2', 1);
  const s = { ...watched(['src/a.ts']), decisions: [a] };
  const b = approval(s, 'gate1+2', 2);
  const paths = (key: string) => {
    const inputHashes = { ...b.inputHashes, 'qa/questions/Q-old.yaml': hash('質問1'), [key]: hash('質問2') };
    return reviewedPaths({ ...s, decisions: [a, { ...b, inputHashes }] }).matches;
  };
  expect(paths('qa/questions/Q-OLD.yaml')).toStrictEqual(allFiles);
  expect(paths('qa/decisions/GATE2-fake.yaml')).toStrictEqual(allFiles);
  expect(paths('qa/questions/Q-other.yaml')).toStrictEqual(['src/a.ts']);
});

test('checks both clocks inclusive at the decision instant and retains sub-millisecond precision', () => {
  const decidedAt = '2026-03-01T00:00:00.0005Z';
  for (const [revisitAt, expected] of [[decidedAt, 'stale'], ['2026-03-01T00:00:00.0006Z', 'valid']] as const) {
    const value = { ...waiver, revisitAt };
    const s = { ...snapshot, incompleteness: [{ ...file('qa/incompleteness/INC-x.yaml', JSON.stringify(value)), value }] };
    const record = { ...approval(s, 'gate1', 1), decidedAt };
    const result = both(s, record);
    expect(result.validity).toBe(expected);
    const due = [{ code: 'revisit_at_due', id: waiver.id }];
    expect(result.issues).toStrictEqual(expected === 'valid' ? [] : due);
    expect(reviewGate({ ...s, decisions: [record] }, now, 'gate2').prerequisiteDecisionId)
      .toBe(expected === 'valid' ? record.id : undefined);
    expect(both(s, record, now + 1).issues).toStrictEqual(due);
  }
});

test('keeps the same baseline snapshot for validation and scope advancement', () => {
  const a = approval(watched(['src/**']), 'gate1+2', 1);
  const s = { ...watched(['src/a.ts']), decisions: [a] };
  const real = approval(s, 'gate1+2', 2);
  let reads = 0;
  const item = { ...real, get baseline() { return reads++ ? a.baseline : real.baseline; } };
  expect(reviewedPaths({ ...s, decisions: [a, item] }).matches).toStrictEqual(['src/a.ts']);
});

test('reports each distinct reference even when another check already reported the same ID', () => {
  const id = 'GATE1-missing';
  const policyReview = { ...downgrade, previousDecisionId: id };
  const s = withFeature(snapshot, { policyReview });
  const missing = { code: 'undefined_reference', id };
  const record = { ...approval(s, 'gate1', 1), policyReview: { ...policyReview, additionalDecisionIds: [id] } };
  expect(both(s, record).issues).toStrictEqual([missing, missing, { code: 'policy_snapshot_mismatch' }]);
  const gate2 = { ...decision('gate2', 2), policyReview, prerequisiteDecisionId: id };
  for (const outcome of ['approved', 'rejected'] as const) {
    expect(both(s, { ...gate2, outcome }).issues.filter(i => i.id === id)).toStrictEqual([missing, missing]);
  }
});

test('treats malformed saved baseline fields as unknown on both monitoring axes', () => {
  const s = watched(['src/a.ts']);
  const item = approval(s, 'gate1+2', 1);
  for (const patch of [
    { commit: 'legacy' }, { currentPaths: [] }, { currentPaths: [1] }, { previousPaths: [1] },
    { previousPaths: [' '] }, { currentPaths: [' '] }, { digest: [hash('旧')] },
    { reconfirmedDecisionIds: [] }, { reconfirmedDecisionIds: ['GATE2-one'] },
    { previousPaths: ['src/**'], reconfirmedDecisionIds: [] },
    { previousPaths: Array<string>(1) }, { currentPaths: Array<string>(1) },
    { previousPaths: ['src/**'], reconfirmedDecisionIds: Array<string>(1) },
    { previousPaths: ['src/**'], reconfirmedDecisionIds: ['GATE2-one', 'GATE2-ONE'] },
  ]) {
    const invalid = structuredClone(item);
    Object.assign(invalid.baseline!, patch);
    const result = both(s, invalid);
    expect(result.issues).toStrictEqual([{ code: 'paths_unknown' }]);
    expect(result.monitoring).toStrictEqual({ comparison: 'unknown', definition: 'unknown' });
  }
});

test('uses the plan of a simultaneous prerequisite and compares its review to the preceding round', () => {
  const a = approval(watched(['src/**'], 'required'), 'gate1+2', 1);
  const s = { ...watched(['src/a.ts'], 'diagnostic', downgrade), decisions: [a] };
  const g1 = approval(s, 'gate1', 2);
  const planned = { ...s, decisions: [a, g1] };
  const design = { ...approval(planned, 'gate2', 2), formalTargets: [] };
  expect(both(planned, design).validity).toBe('valid');
  expect(both(planned, { ...design, proof: undefined }).issues).toStrictEqual([{ code: 'proof_changed' }]);
  const invalid = { ...design, policyReview: { ...downgrade, previousDecisionId: g1.id } };
  expect(both(planned, invalid).issues).toStrictEqual([
    { code: 'undefined_reference', id: g1.id }, { code: 'policy_review_required', id: a.id },
  ]);
});

test('checks explicit plan references against current inputs and allows design-only references', () => {
  const g1 = { ...approval(snapshot, 'gate1', 1), questions: [question.id], incompleteness: [waiver.id] };
  for (const scope of ['design', 'plan'] as const) {
    const s = { ...snapshot,
      questions: [{ ...file('qa/questions/Q-a.yaml', '回答'), value: { ...question, scope } }],
      incompleteness: [{ ...file('qa/incompleteness/INC-a.yaml', '受容'), value: { ...waiver, scope } }],
    };
    expect(both(s, g1).issues).toStrictEqual(scope === 'plan' ? [{ code: 'inputs_changed' }] : []);
  }
});
