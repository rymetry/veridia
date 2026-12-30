import * as z from 'zod/mini';
import { SCHEMA_VERSION, type Parsed, type SchemaProblem } from './problems.ts';
import {
  idSchema,
  nonBlankStringSchema,
  nonNegativeIntSchema,
  omitUndefinedProperties,
  parseWithVersionedSchema,
} from './zod-helpers.ts';

export const RESULT_STATUSES = ['passed', 'failed', 'blocked', 'skipped'] as const;

export type ResultStatus = (typeof RESULT_STATUSES)[number];

export const EXECUTION_MODES = ['deterministic', 'replay_cache', 'live_llm'] as const;

export type ExecutionMode = (typeof EXECUTION_MODES)[number];

export const FAILURE_CLASSIFICATIONS = ['product_defect_candidate', 'runner_infra'] as const;

export type FailureClassification = (typeof FAILURE_CLASSIFICATIONS)[number];

export interface CanonicalResult {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly id: string;
  readonly spec: string;
  readonly case: string;
  readonly envKey: string;
  readonly status: ResultStatus;
  readonly executionMode: ExecutionMode;
  readonly modelCalls: number;
  readonly failure?: FailureClassification;
}

const RESULT_STATUS_SET: ReadonlySet<unknown> = new Set<string>(RESULT_STATUSES);
const EXECUTION_MODE_SET: ReadonlySet<unknown> = new Set<string>(EXECUTION_MODES);
const FAILURE_CLASSIFICATION_SET: ReadonlySet<unknown> = new Set<string>(FAILURE_CLASSIFICATIONS);

const canonicalResultSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: idSchema('result'),
  spec: idSchema('requirement'),
  case: idSchema('testCase'),
  envKey: nonBlankStringSchema(),
  status: z.enum(RESULT_STATUSES),
  executionMode: z.enum(EXECUTION_MODES),
  modelCalls: nonNegativeIntSchema(),
  failure: z.optional(z.enum(FAILURE_CLASSIFICATIONS)),
});

function checkCanonicalResultCrossFields(
  record: Readonly<Record<string, unknown>>,
): readonly SchemaProblem[] {
  const problems: SchemaProblem[] = [];

  if (
    EXECUTION_MODE_SET.has(record.executionMode) &&
    typeof record.modelCalls === 'number' &&
    Number.isSafeInteger(record.modelCalls) &&
    record.modelCalls >= 0
  ) {
    if (record.executionMode === 'live_llm') {
      if (record.modelCalls < 1) {
        problems.push({
          code: 'invalid_value',
          pointer: '/modelCalls',
          message: 'executionMode が live_llm の場合、modelCalls は 1 以上である必要があります',
        });
      }
    } else if (record.modelCalls !== 0) {
      problems.push({
        code: 'invalid_value',
        pointer: '/modelCalls',
        message:
          'executionMode が deterministic または replay_cache の場合、modelCalls は 0 である必要があります',
      });
    }
  }

  if (FAILURE_CLASSIFICATION_SET.has(record.failure) && RESULT_STATUS_SET.has(record.status)) {
    if (record.status !== 'failed' && record.status !== 'blocked') {
      problems.push({
        code: 'invalid_value',
        pointer: '/failure',
        message: 'failure は status が failed または blocked のときだけ指定できます',
      });
    } else if (record.failure === 'runner_infra' && record.status !== 'blocked') {
      problems.push({
        code: 'invalid_value',
        pointer: '/failure',
        message: 'failure が runner_infra の場合、status は blocked である必要があります',
      });
    }
  }

  return problems;
}

export function parseCanonicalResult(raw: unknown): Parsed<CanonicalResult> {
  const parsed = parseWithVersionedSchema(
    raw,
    canonicalResultSchema,
    checkCanonicalResultCrossFields,
  );
  if (!parsed.ok) {
    return parsed;
  }
  return { ok: true, value: omitUndefinedProperties(parsed.value) };
}
