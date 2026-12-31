import { expect, test } from 'vitest';
import {
  parseDecision, parseDesign, parseIncompleteness, parsePlan,
  type DecisionRecord, type GateKind, type IncompletenessRecord,
} from '@veridia/schema';
import { evaluateGateCandidate, evaluateGateDecisions, reviewGate, type GateSnapshot } from '../src/index.ts';
import { audit, decision, featureText, file, hash, now, plan, project, question, snapshot, waiver } from './gate-fixtures.ts';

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
  const standard = { ...snapshot, feature: {
    ...snapshot.feature, plan: { ...plan, tailoring: 'standard-e2e' as const },
    design: { schemaVersion: 1, structuredModel: {}, designModes: [
      { mode: 'structured-model', id: 'MODEL-test', requirements: ['REQ-a'], risks: ['RISK-REQ-a'] },
    ] } as const,
  } };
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
  const requirement = { ...plan.requirements[0]!, allocation: { formalZ3Mr: true, shiftLeftTarget: 'pbt', systemVerification: [] } };
  const formal = { ...snapshot, feature: {
    ...snapshot.feature, plan: { ...plan, requirements: [requirement], formalTargets: [target] },
  } };
  const first = approval(formal, 'gate1', 1);
  expect(both(formal, first).validity).toBe('valid');
  expect(both(formal, { ...first, formalTargets: [] }).issues).toEqual([{ code: 'policy_snapshot_mismatch' }]);
  const critical = { ...formal, feature: { ...formal.feature, plan: { ...formal.feature.plan, tailoring: 'formal-critical' as const } } };
  const mustAudit = approval(critical, 'gate1', 1);
  expect(both(critical, mustAudit).issues).toEqual([{ code: 'audit_missing' }]);
  expect(both(critical, { ...mustAudit, audit: audit(mustAudit.inputHashes) }).validity).toBe('valid');
  const downgraded = { ...formal, decisions: [first], feature: { ...formal.feature, plan: {
    ...formal.feature.plan, formalTargets: [{ ...target, policy: 'diagnostic' as const }],
  } } };
  const next = approval(downgraded, 'gate1', 2);
  expect(both(downgraded, next).issues).toStrictEqual([{ code: 'policy_review_required', id: first.id }]);
  const complete = { ...formal, decisions: [first], feature: { ...formal.feature, design: {
    schemaVersion: 1,
    formalModel: { functions: { total: { requirements: ['REQ-a'] } } },
    designModes: [{ mode: 'formal-z3-mr', id: target.modelId, requirements: ['REQ-a'], risks: ['RISK-REQ-a'] }],
  } as const } };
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
  const narrowed = { ...pair, feature: { ...snapshot.feature, plan: { ...plan, watchPaths: ['other/**'] } } };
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
  const input = { ...planned, feature: { ...planned.feature, design: {
    schemaVersion: 1, designModes: [{ mode: 'exploratory-sbtm', externalCharter: 'SES-x' }],
  } as const }, charters: [charter] };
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
    expect(review.watch).toMatchObject({ ok: true, matches: ['lib/a', 'src/b'] });
    expect(both(input, approval(input, 'gate1+2', 4)).validity).toBe('stale');
    const reviewed = { ...input, feature: { ...input.feature, plan: { ...plan, policyReview: {
      previousDecisionId: other.id, reason: '変更', lostGuarantee: '一意性', alternativeVerification: '照合',
      mappings: [{ from: { modelId: target.modelId, functionId: target.functionId }, to: [] }],
    } } } };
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
  const parsed = parsePlan(raw);
  const design = parseDesign(raw);
  if (!parsed.ok || !design.ok) expect.fail('invalid fixture');
  return {
    ...snapshot,
    feature: { ...file(snapshot.feature.path, JSON.stringify(raw)), plan: parsed.value, design: design.value },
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
      expect(review.watch).toMatchObject({ matches: ['src/a.ts', 'src/b.ts', 'src/c.ts'] });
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
    expect(reviewGate(prior, now, 'gate1+2').issues).toContainEqual({ code: 'policy_review_required', id: first.id });
    expect(both(prior, approval(prior, 'gate1+2', 3)).validity).toBe('stale');
  }
  const prior = { ...c, decisions: [first, second] };
  expect(evaluateGateDecisions(prior, now).gate1.issues).toContainEqual({ code: 'inputs_changed' });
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
    .toMatchObject({ validity: 'valid', monitoring: unchanged });
  expect(evaluateGateDecisions(gap, now).gate2)
    .toMatchObject({ validity: 'unverified', monitoring: { comparison: 'match', definition } });
  const changed = { ...c.watch, files: [file('src/b.ts', 'changed'), file('src/c.ts', 'c')] };
  expect(evaluateGateDecisions({ ...gap, watch: changed }, now).gate2)
    .toMatchObject({ validity: 'unverified', monitoring: { comparison: 'drift', definition } });
  const updated = { ...a, decisions: [last, first, middle] };
  for (const [files, comparison] of [[a.watch.files, 'match'], [changed.files, 'drift'], ['unavailable', 'unknown']] as const) {
    expect(evaluateGateDecisions({ ...updated, watch: { ...a.watch, files } }, now).gate2)
      .toMatchObject({ validity: 'stale', monitoring: { comparison, definition } });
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
  const raw = { ...JSON.parse(Buffer.from(narrow.feature.bytes).toString()), tailoring: 'standard-e2e' };
  const parsed = parsePlan(raw);
  if (!parsed.ok) expect.fail(JSON.stringify(parsed.problems));
  const current = {
    ...narrow, decisions: [first],
    feature: { ...narrow.feature, bytes: Buffer.from(JSON.stringify(raw)), plan: parsed.value },
  };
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
    expect(both({ ...snapshot, decisions: [record] }, g2).issues).toContainEqual({ code: 'traceability_bypass', id: g1.id });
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
