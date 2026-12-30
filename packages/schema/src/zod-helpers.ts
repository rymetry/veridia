import * as z from 'zod/mini';
import { ID_PREFIXES, isNonBlankString, isValidId, type IdKind } from './identifiers.ts';
import { joinPointer, SCHEMA_VERSION, type Parsed, type SchemaProblem } from './problems.ts';

export function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function checkSchemaVersion(
  record: Readonly<Record<string, unknown>>,
): SchemaProblem | undefined {
  if (record.schemaVersion !== SCHEMA_VERSION) {
    return {
      code: 'unsupported_schema_version',
      pointer: '/schemaVersion',
      message: `schemaVersion は ${SCHEMA_VERSION} である必要があります`,
    };
  }
  return undefined;
}

export function issuesToProblems(issues: readonly z.core.$ZodIssue[]): readonly SchemaProblem[] {
  const problems: SchemaProblem[] = [];
  for (const issue of issues) {
    const base = issue.path.map(String);
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) {
        problems.push({
          code: 'unknown_key',
          pointer: joinPointer([...base, key]),
          message: `未定義のキーです: ${key}`,
        });
      }
      continue;
    }
    problems.push({
      code: 'invalid_value',
      pointer: joinPointer(base),
      message: issue.message,
    });
  }
  return problems;
}

export function parseWithVersionedSchema<T>(raw: unknown, schema: z.ZodMiniType<T>): Parsed<T> {
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '',
          message: 'オブジェクトである必要があります',
        },
      ],
    };
  }
  const versionProblem = checkSchemaVersion(raw);
  if (versionProblem !== undefined) {
    return { ok: false, problems: [versionProblem] };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, problems: issuesToProblems(parsed.error.issues) };
  }
  return { ok: true, value: parsed.data };
}

export function nonBlankStringSchema() {
  return z.string().check(z.refine(isNonBlankString, '空白以外の文字列が必要です'));
}

export function idSchema(kind: IdKind) {
  const expected = ID_PREFIXES[kind].join(' または ');
  return z
    .string()
    .check(z.refine((value) => isValidId(value, kind), `${expected} で始まる識別子が必要です`));
}
