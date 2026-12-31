import * as z from 'zod/mini';
import { isIsoTimestampWithTimezone, isNonBlankString } from './identifiers.ts';
import { SCHEMA_VERSION, type Parsed, type SchemaProblem } from './problems.ts';
import {
  addCustomProblem,
  idSchema,
  isoTimestampSchema,
  isPlainArray,
  isPlainRecord,
  issuesToProblems,
  nonBlankStringSchema,
  omitUndefinedProperties,
  optionalArrayRefSchema,
  parseWithVersionedSchema,
  requiredScalarRefSchema,
  sha256Schema,
  strictPlainArray,
  strictPlainObject,
} from './zod-helpers.ts';

export const QUESTION_SCOPES = ['plan', 'design'] as const;

export type QuestionScope = (typeof QUESTION_SCOPES)[number];

export const QUESTION_SOURCES = [
  'undefined_spec',
  'formal_counterexample',
  'neutral_observation',
] as const;

export type QuestionSource = (typeof QUESTION_SOURCES)[number];

export const QUESTION_STATUSES = ['open', 'answered'] as const;

export type QuestionStatus = (typeof QUESTION_STATUSES)[number];

interface QuestionRecordBase {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly id: string;
  readonly feature: string;
  readonly requirements?: readonly string[];
  readonly scope: QuestionScope;
  readonly source: QuestionSource;
  readonly question: string;
  readonly options?: readonly string[];
  readonly counterexample?: string;
}

export interface OpenQuestionRecord extends QuestionRecordBase {
  readonly status: 'open';
}

interface AnswerFields {
  readonly answer: string;
  readonly rationale: string;
  readonly decidedBy: string;
  readonly answeredAt: string;
  readonly operationId?: string;
}

export interface AnswerHistoryEntry extends AnswerFields {
  readonly answerHash: string;
}

export interface AnsweredQuestionRecord extends QuestionRecordBase, AnswerFields {
  readonly status: 'answered';
  readonly history?: readonly AnswerHistoryEntry[];
}

export type QuestionRecord = OpenQuestionRecord | AnsweredQuestionRecord;

const ANSWER_TEXT_FIELDS = ['answer', 'rationale', 'decidedBy'] as const;
const ALL_ANSWER_FIELDS = [...ANSWER_TEXT_FIELDS, 'answeredAt', 'operationId', 'history'] as const;

const operationIdSchema = z.exactOptional(nonBlankStringSchema());
const historySchema = strictPlainArray(
  strictPlainObject({
    answer: nonBlankStringSchema(),
    rationale: nonBlankStringSchema(),
    decidedBy: nonBlankStringSchema(),
    answeredAt: isoTimestampSchema(),
    operationId: operationIdSchema,
    answerHash: sha256Schema(),
  }),
).check(
  z.superRefine<readonly unknown[]>((history, ctx) => {
    for (const [index, entry] of history.entries()) {
      if (index > 0 && isPlainRecord(entry) && !Object.hasOwn(entry, 'operationId')) {
        addCustomProblem(ctx, 'invalid_value', '操作 ID を省略できるのは先頭の旧回答だけです', [
          index, 'operationId',
        ]);
      }
    }
  }, { when: ({ value }) => isPlainArray(value) }),
);

// 未回答時は項目の存在だけを診断する。未知キーは questionBaseSchema で拒否する。
const answerMetadataSchema = z.object({
  operationId: operationIdSchema,
  history: z.exactOptional(historySchema),
});

const questionBaseSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: idSchema('question'),
  feature: requiredScalarRefSchema('feature'),
  requirements: optionalArrayRefSchema('requirement'),
  scope: z.enum(QUESTION_SCOPES),
  source: z.enum(QUESTION_SOURCES),
  question: nonBlankStringSchema(),
  options: z.optional(strictPlainArray(nonBlankStringSchema())),
  counterexample: z.optional(z.string()),
  status: z.enum(QUESTION_STATUSES),
  answer: z.optional(z.unknown()),
  rationale: z.optional(z.unknown()),
  decidedBy: z.optional(z.unknown()),
  answeredAt: z.optional(z.unknown()),
  operationId: z.optional(z.unknown()),
  history: z.optional(z.unknown()),
});

function checkAnswerFields(record: Readonly<Record<string, unknown>>): readonly SchemaProblem[] {
  const problems: SchemaProblem[] = [];

  if (record.status === 'open') {
    for (const field of ALL_ANSWER_FIELDS) {
      const present = field === 'operationId' || field === 'history'
        ? Object.hasOwn(record, field)
        : record[field] !== undefined;
      if (present) {
        problems.push({
          code: 'invalid_value',
          pointer: `/${field}`,
          message: `status が open の場合、${field} は指定できません`,
        });
      }
    }
    return problems;
  }

  const metadata = answerMetadataSchema.safeParse(record);
  if (!metadata.success) {
    for (const problem of issuesToProblems(metadata.error.issues)) problems.push(problem);
  }
  if (record.status === 'answered') {
    if (isPlainArray(record.history) && !Object.hasOwn(record, 'operationId')) {
      problems.push({
        code: 'invalid_value',
        pointer: '/operationId',
        message: '回答履歴がある場合は現在の回答の操作 ID が必要です',
      });
    }
    for (const field of ANSWER_TEXT_FIELDS) {
      const value = record[field];
      if (typeof value !== 'string' || !isNonBlankString(value)) {
        problems.push({
          code: 'invalid_value',
          pointer: `/${field}`,
          message: `status が answered の場合、${field} は空白以外の文字列が必要です`,
        });
      }
    }
    const answeredAt = record.answeredAt;
    if (typeof answeredAt !== 'string' || !isIsoTimestampWithTimezone(answeredAt)) {
      problems.push({
        code: 'invalid_value',
        pointer: '/answeredAt',
        message: 'status が answered の場合、answeredAt はタイムゾーン付き ISO 8601 日時が必要です',
      });
    }
    return problems;
  }

  for (const field of ANSWER_TEXT_FIELDS) {
    const value = record[field];
    if (value !== undefined && (typeof value !== 'string' || !isNonBlankString(value))) {
      problems.push({
        code: 'invalid_value',
        pointer: `/${field}`,
        message: '空白以外の文字列が必要です',
      });
    }
  }
  const answeredAt = record.answeredAt;
  if (
    answeredAt !== undefined &&
    (typeof answeredAt !== 'string' || !isIsoTimestampWithTimezone(answeredAt))
  ) {
    problems.push({
      code: 'invalid_value',
      pointer: '/answeredAt',
      message: 'タイムゾーン付き ISO 8601 日時が必要です',
    });
  }
  return problems;
}

export function parseQuestion(raw: unknown): Parsed<QuestionRecord> {
  const parsed = parseWithVersionedSchema(raw, questionBaseSchema, checkAnswerFields);
  if (!parsed.ok) {
    return parsed;
  }
  const data = parsed.value;
  const base: QuestionRecordBase = omitUndefinedProperties({
    schemaVersion: data.schemaVersion,
    id: data.id,
    feature: data.feature,
    requirements: data.requirements,
    scope: data.scope,
    source: data.source,
    question: data.question,
    options: data.options,
    counterexample: data.counterexample,
  });

  if (data.status === 'open') {
    return {
      ok: true,
      value: {
        ...base,
        status: 'open',
      },
    };
  }

  return {
    ok: true,
    value: omitUndefinedProperties({
      ...base,
      status: 'answered' as const,
      answer: data.answer as string,
      rationale: data.rationale as string,
      decidedBy: data.decidedBy as string,
      answeredAt: data.answeredAt as string,
      operationId: data.operationId as string | undefined,
      history: data.history as readonly AnswerHistoryEntry[] | undefined,
    }),
  };
}
