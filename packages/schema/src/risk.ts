export const RISK_LEVELS = ['Low', 'Medium', 'High'] as const;

export type RiskLevel = (typeof RISK_LEVELS)[number];

export const RISK_SCORES = [1, 2, 3, 4, 5] as const;

export type RiskScore = (typeof RISK_SCORES)[number];

export interface RiskEvaluation {
  readonly score: number;
  readonly computedLevel: RiskLevel;
  readonly effectiveLevel: RiskLevel;
  readonly safeguarded: boolean;
}

export type RiskEvaluationResult =
  | { readonly ok: true; readonly value: RiskEvaluation }
  | {
      readonly ok: false;
      readonly computedLevel: RiskLevel;
      readonly declaredLevel: RiskLevel;
    };

const RISK_LEVEL_SET: ReadonlySet<unknown> = new Set(RISK_LEVELS);
const RISK_SCORE_SET: ReadonlySet<unknown> = new Set<number>(RISK_SCORES);

const RISK_LEVEL_RANK: Readonly<Record<RiskLevel, number>> = {
  Low: 0,
  Medium: 1,
  High: 2,
};

export function isRiskLevel(value: unknown): value is RiskLevel {
  return RISK_LEVEL_SET.has(value);
}

export function isRiskScore(value: unknown): value is RiskScore {
  return RISK_SCORE_SET.has(value);
}

export function computeRiskLevel(impact: RiskScore, probability: RiskScore): RiskLevel {
  if (impact === 5 && probability >= 2) return 'High';
  const score = impact * probability;
  if (score >= 12) return 'High';
  if (score >= 6) return 'Medium';
  return 'Low';
}

export function isRiskLevelBelowComputed(computed: RiskLevel, declared: RiskLevel): boolean {
  return RISK_LEVEL_RANK[declared] < RISK_LEVEL_RANK[computed];
}

export function evaluateRisk(
  impact: RiskScore,
  probability: RiskScore,
  declaredLevel?: RiskLevel,
): RiskEvaluationResult {
  const score = impact * probability;
  const safeguarded = impact === 5 && probability >= 2;
  const computedLevel = computeRiskLevel(impact, probability);
  const effectiveLevel = declaredLevel ?? computedLevel;
  if (isRiskLevelBelowComputed(computedLevel, effectiveLevel)) {
    return { ok: false, computedLevel, declaredLevel: effectiveLevel };
  }
  return {
    ok: true,
    value: {
      score,
      computedLevel,
      effectiveLevel,
      safeguarded,
    },
  };
}
