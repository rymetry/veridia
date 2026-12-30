import * as z from 'zod/mini';
import { GATE_KINDS, type GateKind } from './governance.ts';
import { isValidId, type IdKind } from './identifiers.ts';
import { SCHEMA_VERSION, type Parsed, type SchemaProblem } from './problems.ts';
import {
  expectedPrefixLabel,
  inputHashesSchema,
  isoTimestampSchema,
  isPlainRecord,
  nonBlankStringSchema,
  nonNegativeIntSchema,
  omitUndefinedProperties,
  optionalArrayRefSchema,
  parseWithVersionedSchema,
  requiredScalarRefSchema,
  strictPlainObject,
  validateOptionalScalarRef,
  validateRequiredScalarRef,
} from './zod-helpers.ts';

export const DECISION_OUTCOMES = ['approved', 'rejected'] as const;

export type DecisionOutcome = (typeof DECISION_OUTCOMES)[number];

export const AUDIT_ROLE = 'redteam-auditor' as const;

export type DecisionBaseline = { readonly commit: string } | { readonly digest: string };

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
  baseline: z.optional(
    strictPlainObject({
      commit: z.optional(nonBlankStringSchema()),
      digest: z.optional(nonBlankStringSchema()),
    }),
  ),
  questions: optionalArrayRefSchema('question'),
  defeaters: optionalArrayRefSchema('defeater'),
  incompleteness: optionalArrayRefSchema('incompleteness'),
  audit: z.optional(
    strictPlainObject({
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
    }),
  ),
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

  if (isPlainRecord(record.baseline)) {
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
  let baseline: DecisionBaseline | undefined;
  if (data.baseline !== undefined) {
    baseline =
      data.baseline.commit !== undefined
        ? { commit: data.baseline.commit }
        : { digest: data.baseline.digest as string };
  }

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
      baseline,
      questions: data.questions,
      defeaters: data.defeaters,
      incompleteness: data.incompleteness,
      audit: data.audit,
      note: data.note,
    }),
  };
}
