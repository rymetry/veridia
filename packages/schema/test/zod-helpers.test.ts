import { describe, expect, test } from 'vitest';
import * as z from 'zod/mini';
import {
  addCustomProblem,
  isPlainRecord,
  parseWithVersionedSchema,
  requiredScalarRefSchema,
} from '../src/zod-helpers.ts';
import { SCHEMA_VERSION } from '../src/problems.ts';

describe('zod-helpers nested unrecognized_keys and custom problem code handling', () => {
  test('isPlainRecord accepts plain objects and rejects null, arrays, and primitives', () => {
    expect(isPlainRecord({})).toBe(true);
    expect(isPlainRecord(null)).toBe(false);
    expect(isPlainRecord([])).toBe(false);
    expect(isPlainRecord('text')).toBe(false);
    expect(isPlainRecord(undefined)).toBe(false);
  });

  const nestedSchema = z.strictObject({
    schemaVersion: z.literal(SCHEMA_VERSION),
    items: z.array(
      z.strictObject({
        name: z.string(),
      }),
    ),
  });

  test('prefixes nested unrecognized keys with their parent JSON Pointer segments', () => {
    const parsed = parseWithVersionedSchema(
      {
        schemaVersion: SCHEMA_VERSION,
        items: [{ name: 'ok', unexpected: true }],
      },
      nestedSchema,
    );
    expect(parsed).toEqual({
      ok: false,
      problems: [
        {
          code: 'unknown_key',
          pointer: '/items/0/unexpected',
          message: '未定義のキーです: unexpected',
        },
      ],
    });
  });

  test('preserves custom SchemaProblemCode and falls back to invalid_value for unknown custom params', () => {
    const schema = z.strictObject({
      schemaVersion: z.literal(SCHEMA_VERSION),
      feature: requiredScalarRefSchema('feature'),
      note: z.string().check(
        z.superRefine((value, ctx) => {
          if (value === 'unknown-code') {
            ctx.addIssue({
              code: 'custom',
              message: 'fallback',
              params: { problemCode: 'not_a_real_code' },
            });
          }
          if (value === 'explicit-invalid') {
            addCustomProblem(ctx, 'invalid_value', 'explicit');
          }
        }),
      ),
    });

    const parsed = parseWithVersionedSchema(
      {
        schemaVersion: SCHEMA_VERSION,
        feature: '',
        note: 'unknown-code',
      },
      schema,
    );
    expect(parsed).toEqual({
      ok: false,
      problems: [
        {
          code: 'traceability_bypass',
          pointer: '/feature',
          message: '必須の参照（FEAT-）が未指定または空です',
        },
        {
          code: 'invalid_value',
          pointer: '/note',
          message: 'fallback',
        },
      ],
    });

    const explicitInvalid = parseWithVersionedSchema(
      {
        schemaVersion: SCHEMA_VERSION,
        feature: 'FEAT-1',
        note: 'explicit-invalid',
      },
      schema,
    );
    expect(explicitInvalid).toEqual({
      ok: false,
      problems: [
        {
          code: 'invalid_value',
          pointer: '/note',
          message: 'explicit',
        },
      ],
    });
  });
});
