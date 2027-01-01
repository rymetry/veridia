import type { DecisionRecord, GateKind } from '@veridia/schema';
import { decisionHistory, featureInputs } from './decision-history.ts';
import { assessGatePlan, type GatePlanEvaluation } from './gate-conditions.ts';
import { belongsToGate, readGateInputs, selectSnapshotInputs, type GateInputs } from './gate-inputs.ts';
import type { FeatureInputs } from './requirement-lifecycle.ts';

export type { GatePlanEvaluation } from './gate-conditions.ts';

export interface GatePlanInput extends FeatureInputs {
  readonly gate: GateKind;
  readonly decisionHistory?: readonly DecisionRecord[];
  /** 機能の生バイト。省略すると一括決裁と現行の機能本体との一致は判定できない。 */
  readonly bytes?: Uint8Array;
  readonly nowMs: number;
}

export interface GatePlanSnapshot extends GateInputs {
  readonly decisions: readonly DecisionRecord[];
  readonly gate: GateKind;
  readonly nowMs: number;
}

export function checkGateTime(nowMs: number): void {
  if (!Number.isSafeInteger(nowMs)) throw new RangeError('基準時刻が不正です');
}

function planInputs(request: GatePlanInput | GatePlanSnapshot) {
  if ('feature' in request) {
    const sources = readGateInputs(request);
    return { input: featureInputs(sources), sources, records: request.decisions };
  }
  return { input: request, records: request.decisionHistory ?? [] };
}

/**
 * 値だけを渡す場合も、履歴を含め parseDecision 等で検証したプレーンオブジェクトを使い、判定中は変更しない。
 * 履歴参照には全機能・全 scope の資料を渡す。今回の検査対象はここで選ぶ。
 * 決裁と同じ履歴検査には GateInputs と decisions を渡す。値だけでは過去の質問・台帳・
 * チャーターの生バイトとの一致を判定できず、現行の内容で当時の判断を代用しない。
 */
export function evaluateGatePlan(
  request: GatePlanInput | GatePlanSnapshot,
): GatePlanEvaluation {
  const { gate, nowMs } = request;
  checkGateTime(nowMs);
  const { input, sources, records } = planInputs(request);
  const { featureId } = input.plan;
  const { prior } = decisionHistory(records, input, sources);
  const planOnly = gate === 'gate1';
  return assessGatePlan({
    plan: input.plan, design: input.design, gate, at: nowMs,
    hashes: sources && selectSnapshotInputs(sources, gate).inputHashes,
    questions: input.questions.filter(q => belongsToGate(q, featureId, planOnly)),
    incompleteness: input.incompleteness.filter(inc => belongsToGate(inc, featureId, planOnly)),
    charters: planOnly ? [] : input.charters.filter(c => c.feature === featureId),
  }, prior);
}
