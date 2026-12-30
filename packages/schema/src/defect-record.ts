import * as z from 'zod/mini';
import {
  DEFECT_PRIORITIES,
  DEFECT_SEVERITIES,
  DEFECT_STATES,
  ODC_SOURCES,
  ODC_TRIGGERS,
  type DefectPriority,
  type DefectSeverity,
  type DefectState,
  type OdcClassification,
} from './defect.ts';
import { SCHEMA_VERSION, type Parsed } from './problems.ts';
import {
  idSchema,
  nonBlankStringSchema,
  omitUndefinedProperties,
  optionalArrayRefSchema,
  parseWithVersionedSchema,
  requiredScalarRefSchema,
  strictPlainObject,
} from './zod-helpers.ts';

export interface DefectRecord {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly id: string;
  readonly feature: string;
  readonly requirements?: readonly string[];
  readonly title?: string;
  readonly status: DefectState;
  readonly severity: DefectSeverity;
  readonly priority: DefectPriority;
  readonly odc?: OdcClassification;
}

const defectSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: idSchema('defect'),
  feature: requiredScalarRefSchema('feature'),
  requirements: optionalArrayRefSchema('requirement'),
  title: z.optional(nonBlankStringSchema()),
  status: z.enum(DEFECT_STATES),
  severity: z.enum(DEFECT_SEVERITIES),
  priority: z.enum(DEFECT_PRIORITIES),
  odc: z.optional(
    strictPlainObject({
      source: z.enum(ODC_SOURCES),
      trigger: z.enum(ODC_TRIGGERS),
    }),
  ),
});

export function parseDefect(raw: unknown): Parsed<DefectRecord> {
  const parsed = parseWithVersionedSchema(raw, defectSchema);
  if (!parsed.ok) {
    return parsed;
  }
  return { ok: true, value: omitUndefinedProperties(parsed.value) };
}
