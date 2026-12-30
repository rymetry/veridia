import { describe, expect, test } from 'vitest';
import * as z from 'zod/mini';
import { parseWithVersionedSchema } from '../src/zod-helpers.ts';
import { SCHEMA_VERSION } from '../src/problems.ts';

describe('zod-helpers nested unrecognized_keys pointer handling', () => {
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
});
