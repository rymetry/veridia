import { expect } from 'vitest';
import { parseDecision, parseDesign, parsePlan, type DecisionRecord, type GateKind } from '@veridia/schema';
import { evaluateGateCandidate, evaluateGateDecisions, reviewGate, type GateSnapshot } from '../src/index.ts';
import { decision, featureText, file, hash, now, snapshot } from './gate-fixtures.ts';

export function withFeature(input: GateSnapshot, changes: object) {
  const text = JSON.stringify({ ...JSON.parse(Buffer.from(input.feature.bytes).toString()), ...changes });
  const parsed = parsePlan(JSON.parse(text));
  const design = parseDesign(JSON.parse(text));
  if (!parsed.ok || !design.ok) expect.fail(JSON.stringify([parsed, design]));
  return { ...input, feature: { ...file(input.feature.path, text), plan: parsed.value, design: design.value } };
}

export function approval(input: GateSnapshot, gate: GateKind, index: number): DecisionRecord {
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

export function both(input: GateSnapshot, item: DecisionRecord, clock = now) {
  const proposed = evaluateGateCandidate(input, clock, item);
  const saved = evaluateGateDecisions({ ...input, decisions: [...input.decisions, item] }, clock);
  const result = item.gate === 'gate1' ? saved.gate1 : saved.gate2;
  expect(proposed).toStrictEqual(result);
  return result;
}

export function watched(paths: string[], formal?: 'required' | 'diagnostic', policyReview?: DecisionRecord['policyReview']) {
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

export const downgrade = {
  alternativeVerification: '受入例を追加', lostGuarantee: '一意性',
  mappings: [], previousDecisionId: 'GATE12-1', reason: '入力範囲の変更',
};
export function reviewedPaths(input: GateSnapshot, gate: GateKind = 'gate1+2') {
  const watch = reviewGate(input, now, gate).watch;
  if (!watch?.ok) expect.fail(JSON.stringify(watch));
  return watch;
}

export const allFiles = ['src/a.ts', 'src/b.ts', 'src/c.ts'];
