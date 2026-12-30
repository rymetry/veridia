import * as z from 'zod/mini';
import { SCHEMA_VERSION, type Parsed } from './problems.ts';
import {
  idSchema,
  parseWithVersionedSchema,
  requiredArrayRefSchema,
  requiredScalarRefSchema,
} from './zod-helpers.ts';

export interface ExternalCharterFrontmatter {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly id: string;
  readonly feature: string;
  readonly requirements: readonly string[];
  readonly risks: readonly string[];
}

const externalCharterSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: idSchema('session'),
  feature: requiredScalarRefSchema('feature'),
  requirements: requiredArrayRefSchema('requirement'),
  risks: requiredArrayRefSchema('risk'),
});

export function parseExternalCharter(raw: unknown): Parsed<ExternalCharterFrontmatter> {
  return parseWithVersionedSchema(raw, externalCharterSchema);
}
