import * as z from 'zod/mini';
import {
  ID_PREFIXES,
  isIsoDate,
  isIsoTimestampWithTimezone,
  isNonBlankString,
  isRevisitAt,
  isSha256Hex,
  isValidId,
  type IdKind,
} from './identifiers.ts';
import {
  joinPointer,
  SCHEMA_PROBLEM_CODES,
  SCHEMA_VERSION,
  type Parsed,
  type SchemaProblem,
  type SchemaProblemCode,
} from './problems.ts';

const SCHEMA_PROBLEM_CODE_SET: ReadonlySet<unknown> = new Set<string>(SCHEMA_PROBLEM_CODES);

interface RelativeProblem {
  readonly code: SchemaProblemCode;
  readonly path: readonly (string | number)[];
  readonly message: string;
}

export function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  if (Object.prototype.toString.call(value) !== '[object Object]') return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isPlainArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype;
}

export function snapshotPlainTree(root: unknown): unknown {
  const seen = new Map<object, unknown>();
  const queue: Array<
    | { readonly kind: 'array'; readonly source: readonly unknown[]; readonly target: unknown[] }
    | {
        readonly kind: 'record';
        readonly source: Readonly<Record<string, unknown>>;
        readonly target: Record<string, unknown>;
      }
  > = [];

  const materialize = (value: unknown): unknown => {
    if (isPlainArray(value)) {
      const existing = seen.get(value);
      if (existing !== undefined) return existing;
      const copied: unknown[] = [];
      seen.set(value, copied);
      queue.push({ kind: 'array', source: value, target: copied });
      return copied;
    }
    if (isPlainRecord(value)) {
      const existing = seen.get(value);
      if (existing !== undefined) return existing;
      const copied: Record<string, unknown> = {};
      seen.set(value, copied);
      queue.push({ kind: 'record', source: value, target: copied });
      return copied;
    }
    return value;
  };

  const result = materialize(root);
  for (const frame of queue) {
    if (frame.kind === 'array') {
      for (const index of Array(frame.source.length).keys()) {
        frame.target.push(materialize(frame.source[index]));
      }
    } else {
      for (const key of Object.keys(frame.source)) {
        Object.defineProperty(frame.target, key, {
          value: materialize(frame.source[key]),
          enumerable: true,
        });
      }
    }
  }
  return result;
}

export function strictPlainObject<Shape extends z.core.$ZodShape>(shape: Shape) {
  return z.pipe(
    z.unknown().check(z.refine(isPlainRecord, 'オブジェクトである必要があります')),
    z.strictObject(shape),
  );
}

export function strictPlainArray<Element extends z.core.$ZodType>(
  element: Element,
  minLength?: { readonly min: number; readonly message: string },
) {
  const arraySchema =
    minLength === undefined
      ? z.array(element)
      : z.array(element).check(z.minLength(minLength.min, minLength.message));
  return z.pipe(
    z.unknown().check(z.refine(isPlainArray, '配列である必要があります')),
    arraySchema,
  );
}

type ReferenceKind = IdKind | readonly [IdKind, IdKind];

function referenceKinds(kind: ReferenceKind): readonly IdKind[] {
  return typeof kind === 'string' ? [kind] : kind;
}

export function expectedPrefixLabel(kind: ReferenceKind): string {
  return referenceKinds(kind).flatMap((entry) => ID_PREFIXES[entry]).join(' または ');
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

export function findUnknownKeyProblems(
  record: Readonly<Record<string, unknown>>,
  knownKeys: ReadonlySet<string>,
  parentPath: readonly (string | number)[] = [],
): readonly SchemaProblem[] {
  const problems: SchemaProblem[] = [];
  for (const key of Object.keys(record)) {
    if (!knownKeys.has(key)) {
      problems.push({
        code: 'unknown_key',
        pointer: joinPointer([...parentPath, key]),
        message: `未定義のキーです: ${key}`,
      });
    }
  }
  return problems;
}

export function addCustomProblem(
  ctx: z.core.$RefinementCtx<unknown>,
  code: SchemaProblemCode,
  message: string,
  path?: readonly (string | number)[],
): void {
  ctx.addIssue({
    code: 'custom',
    message,
    ...(path === undefined ? {} : { path: [...path] }),
    params: { problemCode: code },
  });
}

function extractProblemCode(issue: z.core.$ZodIssue): SchemaProblemCode {
  if (issue.code === 'custom' && isPlainRecord(issue.params)) {
    const candidate = issue.params.problemCode;
    if (SCHEMA_PROBLEM_CODE_SET.has(candidate)) {
      return candidate as SchemaProblemCode;
    }
  }
  return 'invalid_value';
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
      code: extractProblemCode(issue),
      pointer: joinPointer(base),
      message: issue.message,
    });
  }
  return problems;
}

export function omitUndefinedProperties<T extends object>(value: T): T {
  const entries = Object.entries(value).filter(([, entryValue]) => entryValue !== undefined);
  return Object.fromEntries(entries) as T;
}

export function parseWithVersionedSchema<T>(
  raw: unknown,
  schema: z.ZodMiniType<T>,
  extraChecks?: (record: Readonly<Record<string, unknown>>) => readonly SchemaProblem[],
): Parsed<T> {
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
  const record = snapshotPlainTree(raw) as Readonly<Record<string, unknown>>;
  const parsed = schema.safeParse(record);
  if (!parsed.success) {
    // Zod は項目レベルの型エラーがあるとオブジェクトレベルの superRefine を実行しないため、失敗時も独立した横断検査を実行する。
    const extraProblems = extraChecks === undefined ? [] : extraChecks(record);
    return { ok: false, problems: [...issuesToProblems(parsed.error.issues), ...extraProblems] };
  }
  const extraProblems =
    extraChecks === undefined
      ? []
      : extraChecks(parsed.data as unknown as Readonly<Record<string, unknown>>);
  if (extraProblems.length > 0) {
    return { ok: false, problems: extraProblems };
  }
  return { ok: true, value: parsed.data };
}

export function nonBlankStringSchema(): z.ZodMiniType<string> {
  return z.string().check(z.refine(isNonBlankString, '空白以外の文字列が必要です'));
}

export function sha256Schema(): z.ZodMiniType<string> {
  return z.string().check(z.refine(isSha256Hex, 'SHA-256（小文字16進64桁）が必要です'));
}

export function idSchema(kind: IdKind): z.ZodMiniType<string> {
  const expected = expectedPrefixLabel(kind);
  return z
    .string()
    .check(z.refine((value) => isValidId(value, kind), `${expected} で始まる識別子が必要です`));
}

export function isoDateSchema(): z.ZodMiniType<string> {
  return z.string().check(z.refine(isIsoDate, 'YYYY-MM-DD 形式の有効な日付が必要です'));
}

export function isoTimestampSchema(): z.ZodMiniType<string> {
  return z
    .string()
    .check(z.refine(isIsoTimestampWithTimezone, 'タイムゾーン付き ISO 8601 日時が必要です'));
}

export function revisitAtSchema(): z.ZodMiniType<string> {
  return z
    .string()
    .check(z.refine(isRevisitAt, 'YYYY-MM-DD またはタイムゾーン付き ISO 8601 日時が必要です'));
}

export function nonNegativeIntSchema(): z.ZodMiniType<number> {
  return z.int().check(z.gte(0, '0 以上の整数である必要があります'));
}

function checkRequiredScalarRef(
  value: unknown,
  kind: ReferenceKind,
): { readonly code: SchemaProblemCode; readonly message: string } | undefined {
  if (value === undefined || value === '') {
    return {
      code: 'traceability_bypass',
      message: `必須の参照（${expectedPrefixLabel(kind)}）が未指定または空です`,
    };
  }
  if (typeof value !== 'string') {
    return {
      code: 'invalid_value',
      message: '文字列である必要があります',
    };
  }
  if (!referenceKinds(kind).some((entry) => isValidId(value, entry))) {
    return {
      code: 'traceability_bypass',
      message: `${expectedPrefixLabel(kind)} で始まる識別子が必要です`,
    };
  }
  return undefined;
}

export function validateRequiredScalarRef(
  value: unknown,
  kind: IdKind,
  pointer: string,
): SchemaProblem | undefined {
  const problem = checkRequiredScalarRef(value, kind);
  if (problem === undefined) {
    return undefined;
  }
  return {
    code: problem.code,
    pointer,
    message: problem.message,
  };
}

export function validatePresentScalarRef(
  value: unknown,
  kind: IdKind,
  pointer: string,
): SchemaProblem | undefined {
  if (typeof value !== 'string' || value === '') {
    return {
      code: 'invalid_value',
      pointer,
      message: '空でない文字列である必要があります',
    };
  }
  if (!isValidId(value, kind)) {
    return {
      code: 'traceability_bypass',
      pointer,
      message: `${expectedPrefixLabel(kind)} で始まる識別子が必要です`,
    };
  }
  return undefined;
}

export function validateOptionalScalarRef(
  value: unknown,
  kind: IdKind,
  pointer: string,
): SchemaProblem | undefined {
  if (value === undefined) {
    return undefined;
  }
  return validatePresentScalarRef(value, kind, pointer);
}

function checkArrayRef(
  value: unknown,
  kind: ReferenceKind,
  required: boolean,
): readonly RelativeProblem[] {
  if (value === undefined) {
    return required
      ? [
          {
            code: 'traceability_bypass',
            path: [],
            message: `必須の参照一覧（${expectedPrefixLabel(kind)}）は 1 件以上必要です`,
          },
        ]
      : [];
  }
  if (!isPlainArray(value)) {
    return [{ code: 'invalid_value', path: [], message: '配列である必要があります' }];
  }
  if (value.length === 0) {
    return required
      ? [
          {
            code: 'traceability_bypass',
            path: [],
            message: `必須の参照一覧（${expectedPrefixLabel(kind)}）は 1 件以上必要です`,
          },
        ]
      : [];
  }
  const expected = expectedPrefixLabel(kind);
  const kinds = referenceKinds(kind);
  const problems: RelativeProblem[] = [];
  for (const [index, element] of value.entries()) {
    if (typeof element !== 'string' || element === '') {
      problems.push({
        code: 'invalid_value',
        path: [index],
        message: '空でない文字列である必要があります',
      });
    } else if (!kinds.some((entry) => isValidId(element, entry))) {
      problems.push({
        code: 'traceability_bypass',
        path: [index],
        message: `${expected} で始まる識別子が必要です`,
      });
    }
  }
  return problems;
}

export function parseRequiredArrayRef(
  value: unknown,
  kind: IdKind,
  pointerSegments: readonly (string | number)[],
): Parsed<readonly string[]> {
  const problems = checkArrayRef(value, kind, true);
  if (problems.length > 0) {
    return {
      ok: false,
      problems: problems.map((problem) => ({
        code: problem.code,
        pointer: joinPointer([...pointerSegments, ...problem.path]),
        message: problem.message,
      })),
    };
  }
  return { ok: true, value: value as readonly string[] };
}

export function validateOptionalArrayRef(
  value: unknown,
  kind: IdKind,
  pointerSegments: readonly (string | number)[],
): readonly SchemaProblem[] {
  return checkArrayRef(value, kind, false).map((problem) => ({
    code: problem.code,
    pointer: joinPointer([...pointerSegments, ...problem.path]),
    message: problem.message,
  }));
}

export function requiredScalarRefSchema(kind: ReferenceKind): z.ZodMiniType<string> {
  return z.pipe(
    z.unknown().check(
      z.superRefine((value, ctx) => {
        const problem = checkRequiredScalarRef(value, kind);
        if (problem !== undefined) {
          addCustomProblem(ctx, problem.code, problem.message);
        }
      }),
    ),
    z.transform((value) => value as string),
  );
}

export function requiredArrayRefSchema(kind: ReferenceKind): z.ZodMiniType<readonly string[]> {
  return z.pipe(
    z.unknown().check(
      z.superRefine((value, ctx) => {
        for (const problem of checkArrayRef(value, kind, true)) {
          addCustomProblem(ctx, problem.code, problem.message, problem.path);
        }
      }),
    ),
    z.transform((value) => value as readonly string[]),
  );
}

export function optionalArrayRefSchema(kind: ReferenceKind): z.ZodMiniType<readonly string[] | undefined> {
  return z.optional(
    z.pipe(
      z.unknown().check(
        z.superRefine((value, ctx) => {
          for (const problem of checkArrayRef(value, kind, false)) {
            addCustomProblem(ctx, problem.code, problem.message, problem.path);
          }
        }),
      ),
      z.transform((value) => {
        const items = value as readonly string[];
        return items.length > 0 ? items : undefined;
      }),
    ),
  );
}

function isValidInputHashKey(key: string): boolean {
  if (key.includes('\0')) return false;
  const pathPart = key.endsWith('#plan') ? key.slice(0, -'#plan'.length) : key;
  return isNonBlankString(pathPart);
}

export function inputHashesSchema(): z.ZodMiniType<Readonly<Record<string, string>>> {
  return z.pipe(
    z.unknown().check(
      z.superRefine((value, ctx) => {
        if (!isPlainRecord(value)) {
          addCustomProblem(ctx, 'invalid_value', 'オブジェクトである必要があります');
          return;
        }
        for (const [key, hash] of Object.entries(value)) {
          if (!isValidInputHashKey(key)) {
            addCustomProblem(ctx, 'invalid_value', '有効なパスキーが必要です', [key]);
            continue;
          }
          if (typeof hash !== 'string' || !isSha256Hex(hash)) {
            addCustomProblem(ctx, 'invalid_value', 'SHA-256（小文字16進64桁）が必要です', [key]);
          }
        }
      }),
    ),
    z.transform((value) => value as Readonly<Record<string, string>>),
  );
}
