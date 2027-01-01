import { createHash } from 'node:crypto';
import { parsePlan, parseDesign } from '@veridia/schema';
import type {
  AnsweredQuestionRecord, DecisionAudit, DecisionRecord, FeaturePlan, GateKind,
  IncompletenessRecord, ProjectConfig,
} from '@veridia/schema';
import type { GateSnapshot } from '../src/gate-decisions.ts';

export const now = Date.parse('2026-03-01T00:00:00Z');
export const featureText = JSON.stringify({
  schemaVersion: 1, featureId: 'FEAT-order', title: '注文', tailoring: 'light-brief',
  watchPaths: ['src/**'],
  requirements: [{
    id: 'REQ-a', summary: '注文を登録する',
    risk: { impact: 1, probability: 2 },
    source: { ref: '注文規約', version: 'v2', text: '商品を注文できる' },
  }],
});
const parsedPlan = parsePlan(JSON.parse(featureText));
const parsedDesign = parseDesign(JSON.parse(featureText));
if (!parsedPlan.ok || !parsedDesign.ok) throw new Error('正本の検証に失敗しました');
export const plan: FeaturePlan = parsedPlan.value;

export const project: ProjectConfig = {
  schemaVersion: 1,
  valueProfile: { impact: { 1: '軽微', 2: '小', 3: '中', 4: '大', 5: '重大' } },
  commonAssumptions: ['日本国内'],
  exitCriteria: [{ id: 'EXIT-a', statement: '誤請求なし', metric: '件', operator: '==', target: 0, due: '2026-06-01' }],
  allowedEnvironments: [{ key: 'dev', urls: ['https://dev.example.org'] }],
};

export const question: AnsweredQuestionRecord = {
  schemaVersion: 1, id: 'Q-answer', feature: plan.featureId, scope: 'plan',
  source: 'undefined_spec', question: '複数購入できるか', status: 'answered',
  answer: 'はい\n"2点まで"', rationale: '契約書', decidedBy: '山田', answeredAt: '2026-02-21T01:02:03Z',
};

export const waiver: IncompletenessRecord = {
  schemaVersion: 1, id: 'INC-waiver', scope: 'plan', feature: plan.featureId,
  description: '海外を除く', safetyNet: '国別の件数照合', status: 'approved', revisitAt: '2026-03-02',
};

export function file(path: string, text: string) {
  return { path, bytes: Buffer.from(text) };
}

export function hash(bytes: Uint8Array | string) {
  return createHash('sha256').update(bytes).digest('hex');
}

export const snapshot: GateSnapshot = {
  project,
  feature: {
    ...file('qa/features/order.yaml', featureText), plan, design: parsedDesign.value,
  },
  questions: [], incompleteness: [], charters: [], decisions: [],
  watch: { environment: { kind: 'non_git' }, files: [file('src/order.ts', 'register()')] },
};

export function audit(inputHashes: DecisionAudit['inputHashes']): DecisionAudit {
  return {
    inputHashes, role: 'redteam-auditor', iterationCount: 2,
    unresolvedFindings: { P0: 0, P1: 0, minor: 1 },
  };
}

export function decision(gate: GateKind, index: number): DecisionRecord {
  return {
    schemaVersion: 1, feature: plan.featureId, gate, id: 'GATE' + gate.slice(4).replace('+', '') + '-' + index,
    decidedBy: '承認者', decidedAt: new Date(now + index).toISOString(), outcome: 'approved',
    inputHashes: {},
  };
}
