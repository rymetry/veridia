import * as z from 'zod/mini';
import { SCHEMA_VERSION, type Parsed } from './problems.ts';
import { idSchema, nonBlankStringSchema, parseWithVersionedSchema } from './zod-helpers.ts';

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

const canonicalResultSchema = z
  .strictObject({
    schemaVersion: z.literal(SCHEMA_VERSION),
    id: idSchema('result'),
    spec: idSchema('requirement'),
    case: idSchema('testCase'),
    envKey: nonBlankStringSchema(),
    status: z.enum(RESULT_STATUSES),
    executionMode: z.enum(EXECUTION_MODES),
    modelCalls: z
      .int()
      .check(z.gte(0, { abort: true, error: '0 以上の整数である必要があります' })),
    failure: z.optional(z.enum(FAILURE_CLASSIFICATIONS)),
  })
  .check(
    z.superRefine((value, ctx) => {
      if (value.executionMode === 'live_llm') {
        if (value.modelCalls < 1) {
          ctx.addIssue({
            code: 'custom',
            path: ['modelCalls'],
            message: 'executionMode が live_llm の場合、modelCalls は 1 以上である必要があります',
          });
        }
      } else if (value.modelCalls !== 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['modelCalls'],
          message:
            'executionMode が deterministic または replay_cache の場合、modelCalls は 0 である必要があります',
        });
      }

      if (value.failure !== undefined) {
        if (value.status !== 'failed' && value.status !== 'blocked') {
          ctx.addIssue({
            code: 'custom',
            path: ['failure'],
            message: 'failure は status が failed または blocked のときだけ指定できます',
          });
        } else if (value.failure === 'runner_infra' && value.status !== 'blocked') {
          ctx.addIssue({
            code: 'custom',
            path: ['failure'],
            message: 'failure が runner_infra の場合、status は blocked である必要があります',
          });
        }
      }
    }),
  );

export function parseCanonicalResult(raw: unknown): Parsed<CanonicalResult> {
  return parseWithVersionedSchema(raw, canonicalResultSchema);
}
