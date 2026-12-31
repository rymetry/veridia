import * as z from 'zod/mini';
import { GATE_KINDS, type GateKind } from './governance.ts';
import { isValidId, type IdKind } from './identifiers.ts';
import { SCHEMA_VERSION, type Parsed, type SchemaProblem } from './problems.ts';
import { approvedTargetsSchema, policyReviewSchema, type ApprovedTarget, type PolicyReview } from './targets.ts';
import {
  addCustomProblem,
  expectedPrefixLabel,
  inputHashesSchema,
  isoTimestampSchema,
  isPlainArray,
  isPlainRecord,
  issuesToProblems,
  nonBlankStringSchema,
  nonNegativeIntSchema,
  omitUndefinedProperties,
  optionalArrayRefSchema,
  parseWithVersionedSchema,
  requiredArrayRefSchema,
  requiredScalarRefSchema,
  sha256Schema,
  snapshotPlainTree,
  strictPlainArray,
  strictPlainObject,
  validateOptionalScalarRef,
  validateRequiredScalarRef,
} from './zod-helpers.ts';

export const DECISION_OUTCOMES = ['approved', 'rejected'] as const;

export type DecisionOutcome = (typeof DECISION_OUTCOMES)[number];

export const AUDIT_ROLE = 'redteam-auditor' as const;

export interface WatchBaseline {
  readonly commit?: never;
  readonly previousPaths: readonly string[];
  readonly currentPaths: readonly string[];
  readonly reconfirmedDecisionIds?: readonly string[];
  readonly method: 'git' | 'raw';
  readonly digest: string;
}

type LegacyBaseline = {
  readonly previousPaths?: never;
  readonly currentPaths?: never;
  readonly reconfirmedDecisionIds?: never;
  readonly method?: never;
} & ({ readonly commit: string; readonly digest?: never } | { readonly digest: string; readonly commit?: never });

export type DecisionBaseline = LegacyBaseline | WatchBaseline;

export type ProofIdentity = Readonly<z.output<typeof proofSchema>>;

export interface AuditUnresolvedFindings {
  readonly P0: number;
  readonly P1: number;
  readonly minor: number;
}

export interface DecisionAudit {
  readonly role: typeof AUDIT_ROLE;
  readonly iterationCount: number;
  readonly inputHashes: Readonly<Record<string, string>>;
  readonly unresolvedFindings: AuditUnresolvedFindings;
  readonly independentExpectations?: readonly string[];
  readonly rationale?: readonly string[];
  readonly discrepancies?: readonly string[];
  readonly unverified?: readonly string[];
}

export interface DecisionRecord {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly id: string;
  readonly gate: GateKind;
  readonly feature: string;
  readonly outcome: DecisionOutcome;
  readonly decidedBy: string;
  readonly decidedAt: string;
  readonly inputHashes: Readonly<Record<string, string>>;
  readonly prerequisiteDecisionId?: string;
  readonly baseline?: DecisionBaseline;
  readonly formalTargets?: readonly ApprovedTarget[];
  readonly policyReview?: PolicyReview;
  readonly proof?: ProofIdentity;
  readonly questions?: readonly string[];
  readonly defeaters?: readonly string[];
  readonly incompleteness?: readonly string[];
  readonly audit?: DecisionAudit;
  readonly note?: string;
}

const GATE_ID_KIND: Readonly<Record<GateKind, IdKind>> = {
  gate1: 'decisionGate1',
  gate2: 'decisionGate2',
  'gate1+2': 'decisionGate12',
};

const proofSchema = z.pipe(
  z.unknown().check(z.refine(isPlainRecord, 'オブジェクトである必要があります')),
  z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('valid'), digest: sha256Schema() }),
    z.strictObject({ status: z.enum(['not_required', 'disconnected', 'incomplete']) }),
  ]),
);

const legacyBaselineSchema = strictPlainObject({
  commit: z.exactOptional(nonBlankStringSchema()),
  digest: z.exactOptional(nonBlankStringSchema()),
});
const watchBaselineSchema = strictPlainObject({
  previousPaths: strictPlainArray(nonBlankStringSchema()),
  currentPaths: strictPlainArray(nonBlankStringSchema(), {
    min: 1,
    message: '現在の監視パスが 1 件以上必要です',
  }),
  reconfirmedDecisionIds: z.exactOptional(requiredArrayRefSchema(['decisionGate2', 'decisionGate12'])),
  method: z.enum(['git', 'raw']),
  digest: sha256Schema(),
}).check(z.superRefine(({ reconfirmedDecisionIds, previousPaths }, ctx) => {
  if (isPlainArray(reconfirmedDecisionIds) && isPlainArray(previousPaths) && previousPaths.length === 0) {
    addCustomProblem(ctx, 'traceability_bypass', '再確認する旧監視パスが 1 件以上必要です', ['previousPaths']);
  }
}, { when: () => true }));

function hasWatchFields(baseline: Readonly<Record<string, unknown>>): boolean {
  return 'previousPaths' in baseline || 'currentPaths' in baseline || 'method' in baseline
    || 'reconfirmedDecisionIds' in baseline;
}

// union で失敗をまとめると、未定義キーや不足項目の位置が失われる。
const baselineSchema = z.transform((input, ctx) => {
  const schema =
    isPlainRecord(input) && hasWatchFields(input) ? watchBaselineSchema : legacyBaselineSchema;
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  for (const issue of parsed.error.issues) ctx.issues.push({ ...issue, input: undefined });
  return z.NEVER;
});

const auditItems = z.exactOptional(strictPlainArray(nonBlankStringSchema()));
const auditSchema = strictPlainObject({
  role: z.literal(AUDIT_ROLE),
  iterationCount: z
    .int()
    .check(
      z.gte(1, '1 以上 3 以下の整数である必要があります'),
      z.lte(3, '1 以上 3 以下の整数である必要があります'),
    ),
  inputHashes: inputHashesSchema(),
  unresolvedFindings: strictPlainObject({
    P0: nonNegativeIntSchema(),
    P1: nonNegativeIntSchema(),
    minor: nonNegativeIntSchema(),
  }),
  independentExpectations: auditItems,
  rationale: auditItems,
  discrepancies: auditItems,
  unverified: auditItems,
});

export function parseDecisionAudit(raw: unknown): Parsed<DecisionAudit> {
  const parsed = auditSchema.safeParse(snapshotPlainTree(raw));
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, problems: issuesToProblems(parsed.error.issues) };
}

const decisionBaseSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.optional(z.unknown()),
  gate: z.enum(GATE_KINDS),
  feature: requiredScalarRefSchema('feature'),
  outcome: z.enum(DECISION_OUTCOMES),
  decidedBy: nonBlankStringSchema(),
  decidedAt: isoTimestampSchema(),
  inputHashes: inputHashesSchema(),
  prerequisiteDecisionId: z.optional(z.unknown()),
  baseline: z.exactOptional(baselineSchema),
  formalTargets: z.exactOptional(approvedTargetsSchema),
  policyReview: z.exactOptional(policyReviewSchema),
  proof: z.exactOptional(proofSchema),
  questions: optionalArrayRefSchema('question'),
  defeaters: optionalArrayRefSchema('defeater'),
  incompleteness: optionalArrayRefSchema('incompleteness'),
  audit: z.exactOptional(auditSchema),
  note: z.optional(nonBlankStringSchema()),
});

export function isValidDecisionIdForGate(id: string, gate: GateKind): boolean {
  return isValidId(id, GATE_ID_KIND[gate]);
}

function isGateKind(gate: unknown): gate is GateKind {
  return gate === 'gate1' || gate === 'gate2' || gate === 'gate1+2';
}

function checkDecisionCrossFields(
  record: Readonly<Record<string, unknown>>,
): readonly SchemaProblem[] {
  const problems: SchemaProblem[] = [];

  if (isGateKind(record.gate)) {
    if (typeof record.id !== 'string' || !isValidDecisionIdForGate(record.id, record.gate)) {
      problems.push({
        code: 'invalid_value',
        pointer: '/id',
        message: `${expectedPrefixLabel(GATE_ID_KIND[record.gate])} で始まる識別子が必要です`,
      });
    }
  } else {
    const validAnyGate =
      typeof record.id === 'string' &&
      (isValidId(record.id, 'decisionGate1') ||
        isValidId(record.id, 'decisionGate2') ||
        isValidId(record.id, 'decisionGate12'));
    if (!validAnyGate) {
      problems.push({
        code: 'invalid_value',
        pointer: '/id',
        message: 'GATE1-、GATE2- または GATE12- で始まる識別子が必要です',
      });
    }
  }

  if (record.gate === 'gate1' || record.gate === 'gate1+2') {
    if (record.prerequisiteDecisionId !== undefined) {
      problems.push({
        code: 'invalid_value',
        pointer: '/prerequisiteDecisionId',
        message: `${record.gate} では prerequisiteDecisionId を指定できません`,
      });
    }
  } else if (record.gate === 'gate2' && record.outcome === 'approved') {
    const prerequisiteProblem = validateRequiredScalarRef(
      record.prerequisiteDecisionId,
      'decisionGate1',
      '/prerequisiteDecisionId',
    );
    if (prerequisiteProblem !== undefined) {
      problems.push(prerequisiteProblem);
    }
  } else {
    const prerequisiteProblem = validateOptionalScalarRef(
      record.prerequisiteDecisionId,
      'decisionGate1',
      '/prerequisiteDecisionId',
    );
    if (prerequisiteProblem !== undefined) {
      problems.push(prerequisiteProblem);
    }
  }

  if (isPlainRecord(record.baseline) && !hasWatchFields(record.baseline)) {
    const hasCommit = record.baseline.commit !== undefined;
    const hasDigest = record.baseline.digest !== undefined;
    if (hasCommit === hasDigest) {
      problems.push({
        code: 'invalid_value',
        pointer: '/baseline',
        message: 'baseline には commit と digest のどちらか一方だけを指定してください',
      });
    }
  }

  return problems;
}

export function parseDecision(raw: unknown): Parsed<DecisionRecord> {
  const parsed = parseWithVersionedSchema(raw, decisionBaseSchema, checkDecisionCrossFields);
  if (!parsed.ok) {
    return parsed;
  }
  const data = parsed.value;

  return {
    ok: true,
    value: omitUndefinedProperties({
      schemaVersion: data.schemaVersion,
      id: data.id as string,
      gate: data.gate,
      feature: data.feature,
      outcome: data.outcome,
      decidedBy: data.decidedBy,
      decidedAt: data.decidedAt,
      inputHashes: data.inputHashes,
      prerequisiteDecisionId: data.prerequisiteDecisionId as string | undefined,
      baseline: data.baseline as DecisionBaseline | undefined,
      formalTargets: data.formalTargets,
      policyReview: data.policyReview,
      proof: data.proof,
      questions: data.questions,
      defeaters: data.defeaters,
      incompleteness: data.incompleteness,
      audit: data.audit,
      note: data.note,
    }),
  };
}
