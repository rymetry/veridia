import * as z from 'zod/mini';
import { SCHEMA_VERSION, type Parsed, type SchemaProblem } from './problems.ts';
import {
  idSchema,
  isPlainArray,
  nonBlankStringSchema,
  omitUndefinedProperties,
  optionalArrayRefSchema,
  parseWithVersionedSchema,
  requiredScalarRefSchema,
  revisitAtSchema,
  snapshotPlainArray,
  validateOptionalArrayRef,
} from './zod-helpers.ts';

export const INCOMPLETENESS_SCOPES = ['plan', 'design'] as const;

export type IncompletenessScope = (typeof INCOMPLETENESS_SCOPES)[number];

export const INCOMPLETENESS_STATUSES = ['proposed', 'approved', 'closed'] as const;

export type IncompletenessStatus = (typeof INCOMPLETENESS_STATUSES)[number];

export interface IncompletenessRecord {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly id: string;
  readonly feature: string;
  readonly scope: IncompletenessScope;
  readonly requirements?: readonly string[];
  readonly defeaters?: readonly string[];
  readonly description: string;
  readonly safetyNet: string;
  readonly revisitAt: string;
  readonly status: IncompletenessStatus;
}

const incompletenessBaseSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: idSchema('incompleteness'),
  feature: requiredScalarRefSchema('feature'),
  scope: z.enum(INCOMPLETENESS_SCOPES),
  requirements: optionalArrayRefSchema('requirement'),
  defeaters: z.optional(z.transform(snapshotPlainArray)),
  description: nonBlankStringSchema(),
  safetyNet: nonBlankStringSchema(),
  revisitAt: revisitAtSchema(),
  status: z.enum(INCOMPLETENESS_STATUSES),
});

function checkIncompletenessTargets(
  record: Readonly<Record<string, unknown>>,
): readonly SchemaProblem[] {
  if (record.scope === 'plan') {
    if (record.defeaters !== undefined) {
      return [
        {
          code: 'invalid_value',
          pointer: '/defeaters',
          message: 'scope が plan の場合、defeaters は指定できません',
        },
      ];
    }
    return [];
  }

  const problems: SchemaProblem[] = [
    ...validateOptionalArrayRef(record.defeaters, 'defeater', ['defeaters']),
  ];
  if (
    record.scope === 'design' &&
    isPlainArray(record.requirements) &&
    record.requirements.length > 0 &&
    isPlainArray(record.defeaters) &&
    record.defeaters.length > 0
  ) {
    problems.push({
      code: 'invalid_value',
      pointer: '/defeaters',
      message: 'requirements と defeaters はどちらか一方だけ指定できます',
    });
  }
  return problems;
}

export function parseIncompleteness(raw: unknown): Parsed<IncompletenessRecord> {
  const parsed = parseWithVersionedSchema(
    raw,
    incompletenessBaseSchema,
    checkIncompletenessTargets,
  );
  if (!parsed.ok) {
    return parsed;
  }
  const data = parsed.value;
  const defeaters =
    data.defeaters !== undefined && (data.defeaters as readonly string[]).length > 0
      ? (data.defeaters as readonly string[])
      : undefined;

  return {
    ok: true,
    value: omitUndefinedProperties({
      schemaVersion: data.schemaVersion,
      id: data.id,
      feature: data.feature,
      scope: data.scope,
      requirements: data.requirements,
      defeaters,
      description: data.description,
      safetyNet: data.safetyNet,
      revisitAt: data.revisitAt,
      status: data.status,
    }),
  };
}
