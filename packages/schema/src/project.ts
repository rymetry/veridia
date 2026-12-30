import * as z from 'zod/mini';
import { isNonBlankString } from './identifiers.ts';
import { joinPointer, SCHEMA_VERSION, type Parsed, type SchemaProblem } from './problems.ts';
import {
  idSchema,
  isoDateSchema,
  isPlainArray,
  isPlainRecord,
  nonBlankStringSchema,
  parseWithVersionedSchema,
  plainArrayEntries,
  strictPlainArray,
  strictPlainObject,
} from './zod-helpers.ts';

export const EXIT_OPERATORS = ['<', '<=', '==', '>=', '>'] as const;

export type ExitOperator = (typeof EXIT_OPERATORS)[number];

export interface ValueProfileImpact {
  readonly '1': string;
  readonly '2': string;
  readonly '3': string;
  readonly '4': string;
  readonly '5': string;
}

export interface ValueProfile {
  readonly impact: ValueProfileImpact;
}

export interface AllowedEnvironment {
  readonly key: string;
  readonly urls: readonly string[];
}

export interface ExitCriterion {
  readonly id: string;
  readonly statement: string;
  readonly metric: string;
  readonly operator: ExitOperator;
  readonly target: number;
  readonly due: string;
}

export interface ProjectConfig {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly valueProfile: ValueProfile;
  readonly allowedEnvironments: readonly AllowedEnvironment[];
  readonly commonAssumptions: readonly string[];
  readonly exitCriteria: readonly ExitCriterion[];
}

const projectSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  valueProfile: strictPlainObject({
    impact: strictPlainObject({
      '1': nonBlankStringSchema(),
      '2': nonBlankStringSchema(),
      '3': nonBlankStringSchema(),
      '4': nonBlankStringSchema(),
      '5': nonBlankStringSchema(),
    }),
  }),
  allowedEnvironments: strictPlainArray(
    strictPlainObject({
      key: nonBlankStringSchema(),
      urls: strictPlainArray(nonBlankStringSchema(), {
        min: 1,
        message: '1 件以上の URL が必要です',
      }),
    }),
  ),
  commonAssumptions: strictPlainArray(nonBlankStringSchema()),
  exitCriteria: strictPlainArray(
    strictPlainObject({
      id: idSchema('exitCriterion'),
      statement: nonBlankStringSchema(),
      metric: nonBlankStringSchema(),
      operator: z.enum(EXIT_OPERATORS),
      target: z.number(),
      due: isoDateSchema(),
    }),
  ),
});

function checkDuplicateEnvironmentKeys(
  record: Readonly<Record<string, unknown>>,
): readonly SchemaProblem[] {
  if (!isPlainArray(record.allowedEnvironments)) {
    return [];
  }
  const seen = new Set<string>();
  const problems: SchemaProblem[] = [];
  for (const [index, entry] of plainArrayEntries(record.allowedEnvironments)) {
    if (!isPlainRecord(entry) || typeof entry.key !== 'string' || !isNonBlankString(entry.key)) {
      continue;
    }
    if (seen.has(entry.key)) {
      problems.push({
        code: 'invalid_value',
        pointer: joinPointer(['allowedEnvironments', index, 'key']),
        message: '環境キーが重複しています',
      });
    } else {
      seen.add(entry.key);
    }
  }
  return problems;
}

export function parseProject(raw: unknown): Parsed<ProjectConfig> {
  return parseWithVersionedSchema(raw, projectSchema, checkDuplicateEnvironmentKeys);
}
