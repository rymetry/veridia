export const SCHEMA_VERSION = 1;

export const SCHEMA_PROBLEM_CODES = [
  'unsupported_schema_version',
  'unknown_key',
  'invalid_value',
  'risk_level_below_computed',
  'light_brief_with_high_risk',
  'required_design_mode_missing',
  'unknown_design_mode',
  'design_model_missing',
  'design_mode_unimplemented',
  'undeclared_design_model',
  'duplicate_id',
  'undefined_reference',
  'foreign_reference',
  'traceability_bypass',
] as const;

export type SchemaProblemCode = (typeof SCHEMA_PROBLEM_CODES)[number];

export const DIAGNOSTIC_CODES = [
  'project_missing',
  'unexpected_file',
  'yaml_syntax',
  ...SCHEMA_PROBLEM_CODES,
] as const;

export type DiagnosticCode = (typeof DIAGNOSTIC_CODES)[number];

export interface SchemaProblem {
  readonly code: SchemaProblemCode;
  readonly pointer: string;
  readonly message: string;
}

export type Parsed<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly problems: readonly SchemaProblem[] };

/** RFC 6901 に従い、`~` を先に置換してから `/` を置換する。 */
export function escapePointerSegment(segment: string): string {
  return segment.replaceAll('~', '~0').replaceAll('/', '~1');
}

export function joinPointer(segments: readonly (string | number)[]): string {
  return segments.map((segment) => `/${escapePointerSegment(String(segment))}`).join('');
}
