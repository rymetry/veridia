import {
  DECISION_OUTCOMES,
  DIAGNOSTIC_CODES,
  GATE_KINDS,
  isNonBlankString,
  isRevisitAt,
  isValidId,
  RISK_LEVELS,
  TAILORING_PROFILES,
  type IdKind,
} from '@veridia/schema';
import { isPlainRecord, type Diagnostic, type FileMetadata } from './workspace-facts.ts';

function record(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isPlainRecord(value) && Object.keys(value).every((key) => keys.includes(key));
}

function id(value: unknown, kind: IdKind): boolean {
  return typeof value === 'string' && isValidId(value, kind);
}

function location(value: Record<string, unknown>, path: string): boolean {
  return value.path === path && typeof value.message === 'string' &&
    (value.line === null || (Number.isSafeInteger(value.line) && Number(value.line) > 0));
}

function diagnostic(value: unknown, path: string): boolean {
  return record(value, ['code', 'path', 'line', 'pointer', 'message']) &&
    location(value, path) && typeof value.pointer === 'string' &&
    DIAGNOSTIC_CODES.some((code) => value.code === code);
}

export function validDiagnostics(value: unknown, path: string): value is Diagnostic[] {
  return Array.isArray(value) && value.every((item) => diagnostic(item, path));
}

function validFeature(value: unknown): boolean {
  if (!record(value, ['featureId', 'title', 'tailoring', 'risks'])) return false;
  const { featureId, title, tailoring, risks } = value;
  return id(featureId, 'feature') &&
    (title === null || (typeof title === 'string' && isNonBlankString(title))) &&
    (tailoring === null || TAILORING_PROFILES.some((profile) => profile === tailoring)) &&
    record(risks, RISK_LEVELS) && RISK_LEVELS.every((level) =>
      Number.isSafeInteger(risks[level]) && Number(risks[level]) >= 0);
}

function validRevisit(value: unknown, path: string): boolean {
  return record(value, ['code', 'id', 'feature', 'status', 'revisitAt', 'path', 'line', 'pointer', 'message']) &&
    location(value, path) && value.line !== null &&
    value.code === 'revisit_at_due' && value.pointer === '/revisitAt' &&
    id(value.feature, 'feature') && id(value.id, 'incompleteness') &&
    (value.status === 'approved' || value.status === 'proposed') &&
    typeof value.revisitAt === 'string' && isRevisitAt(value.revisitAt);
}

export function validMetadata(value: unknown, path: string): value is FileMetadata {
  if (!record(value, ['feature', 'openQuestion', 'decision', 'revisit', 'externalCharters', 'onResolved'])) return false;
  const { feature, openQuestion, decision, revisit, externalCharters, onResolved } = value;
  return (feature === undefined || validFeature(feature)) &&
    (openQuestion === undefined || typeof openQuestion === 'boolean') &&
    (decision === undefined || (record(decision, ['gate', 'outcome']) &&
      GATE_KINDS.some((gate) => gate === decision.gate) &&
      DECISION_OUTCOMES.some((outcome) => outcome === decision.outcome))) &&
    (revisit === undefined || validRevisit(revisit, path)) &&
    (externalCharters === undefined || (Array.isArray(externalCharters) &&
      externalCharters.every((item) => id(item, 'session')))) &&
    (onResolved === undefined || (Array.isArray(onResolved) && onResolved.every((item) =>
      record(item, ['pointers', 'diagnostic']) && Array.isArray(item.pointers) && item.pointers.length > 0 &&
      item.pointers.every((pointer) => typeof pointer === 'string') &&
      diagnostic(item.diagnostic, path))));
}
