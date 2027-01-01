export const ID_KINDS = [
  'feature',
  'requirement',
  'risk',
  'model',
  'session',
  'defeater',
  'exitCriterion',
  'question',
  'incompleteness',
  'defect',
  'decisionGate1',
  'decisionGate2',
  'decisionGate12',
  'result',
  'testCase',
] as const;

export type IdKind = (typeof ID_KINDS)[number];

export const ID_PREFIXES = {
  feature: ['FEAT-'],
  requirement: ['REQ-', 'SPEC-'],
  risk: ['RISK-'],
  model: ['MODEL-'],
  session: ['SES-'],
  defeater: ['DEF-'],
  exitCriterion: ['EXIT-'],
  question: ['Q-'],
  incompleteness: ['INC-'],
  defect: ['BUG-'],
  decisionGate1: ['GATE1-'],
  decisionGate2: ['GATE2-'],
  decisionGate12: ['GATE12-'],
  result: ['RES-'],
  testCase: ['CASE-'],
} as const satisfies Readonly<Record<IdKind, readonly [string, ...string[]]>>;

const ID_BODY = /^[A-Za-z0-9._-]+$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:Z|([+-])(\d{2})(?::(\d{2}))?)$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
// Unicode White_Space（U+0085 NEL 等を含む）と BOM を空白として扱う。
const NON_BLANK_CHAR = /[^\p{White_Space}\uFEFF]/u;

export function isValidId(value: string, kind: IdKind): boolean {
  return ID_PREFIXES[kind].some(
    (prefix) => value.startsWith(prefix) && ID_BODY.test(value.slice(prefix.length)),
  );
}

export function classifyId(value: string): IdKind | undefined {
  return ID_KINDS.find((kind) => isValidId(value, kind));
}

export function normalizeId(value: string): string {
  return value.toLowerCase();
}

export function riskIdFor(requirementId: string): string {
  return `RISK-${requirementId}`;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) {
    return 30;
  }
  return 31;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

function dateParts(value: string) {
  if (typeof value !== 'string') return null;
  const match = ISO_DATE.exec(value);
  if (!match) return null;
  return isValidCalendarDate(Number(match[1]), Number(match[2]), Number(match[3])) ? match : null;
}

function timestampParts(value: string) {
  if (typeof value !== 'string') return null;
  const match = ISO_TIMESTAMP.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59) {
    return null;
  }
  if (match[6] !== undefined && !(Number(match[6]) <= 59)) {
    return null;
  }
  if (match[8] !== undefined) {
    const offsetHour = Number(match[9]);
    const offsetMinute = match[10] === undefined ? 0 : Number(match[10]);
    if (!(offsetHour <= 23 && offsetMinute <= 59)) {
      return null;
    }
    if (match[8] === '-' && offsetHour === 0 && offsetMinute === 0) {
      return null;
    }
  }
  return match;
}

export function isIsoDate(value: string): boolean {
  return dateParts(value) !== null;
}

export function isIsoTimestampWithTimezone(value: string): boolean {
  return timestampParts(value) !== null;
}

export function isRevisitAt(value: string): boolean {
  return isIsoDate(value) || isIsoTimestampWithTimezone(value);
}

export function isRevisitAtDue(revisitAt: string, nowMs: number): boolean {
  const parts = dateParts(revisitAt) ?? timestampParts(revisitAt);
  if (!parts) throw new RangeError('再評価期限が正しくありません。');
  if (!Number.isSafeInteger(nowMs)) throw new RangeError('基準時刻が正しくありません。');

  const { epochMs, remainder } = instant(parts);
  return /[1-9]/.test(remainder) ? nowMs > epochMs : nowMs >= epochMs;
}

export function compareTimestamps(left: string, right: string): number {
  const leftParts = timestampParts(left);
  const rightParts = timestampParts(right);
  if (!leftParts || !rightParts) throw new RangeError('日時が正しくありません。');
  const a = instant(leftParts);
  const b = instant(rightParts);
  if (a.epochMs !== b.epochMs) return a.epochMs - b.epochMs;
  const length = Math.max(a.remainder.length, b.remainder.length);
  const x = a.remainder.padEnd(length, '0');
  const y = b.remainder.padEnd(length, '0');
  return Number(x > y) - Number(x < y);
}

function instant(parts: RegExpExecArray) {
  const [
    , year, month, day, hour = 0, minute = 0, second = 0, fraction = '',
    sign, offsetHour = 0, offsetMinute = 0,
  ] = parts;
  // Date.UTC は 0〜99 年に 1900 を加える。
  const date = new Date(0);
  date.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  const milliseconds = Number(fraction.slice(0, 3).padEnd(3, '0'));
  date.setUTCHours(Number(hour), Number(minute), Number(second), milliseconds);
  const offsetMs = (Number(offsetHour) * 60 + Number(offsetMinute)) * 60_000;
  const epochMs = date.getTime() - (sign === '-' ? -offsetMs : offsetMs);
  return { epochMs, remainder: fraction.slice(3) };
}

export function isSha256Hex(value: string): boolean {
  return SHA256_HEX.test(value);
}

export function isNonBlankString(value: string): boolean {
  return NON_BLANK_CHAR.test(value);
}
