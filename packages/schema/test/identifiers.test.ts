import { describe, expect, test } from 'vitest';
import {
  classifyId,
  compareTimestamps,
  DIAGNOSTIC_CODES,
  escapePointerSegment,
  ID_PREFIXES,
  isIsoDate,
  isIsoTimestampWithTimezone,
  isNonBlankString,
  isRevisitAt,
  isSha256Hex,
  isValidId,
  joinPointer,
  normalizeId,
  riskIdFor,
  SCHEMA_PROBLEM_CODES,
  SCHEMA_VERSION,
  type IdKind,
} from '../src/index.ts';

describe('problems and JSON Pointer helpers', () => {
  test('exposes schema version 1 and exact problem/diagnostic code lists', () => {
    expect(SCHEMA_VERSION).toBe(1);
    expect(SCHEMA_PROBLEM_CODES).toEqual([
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
    ]);
    expect(DIAGNOSTIC_CODES).toEqual([
      'project_missing',
      'unexpected_file',
      'yaml_syntax',
      ...SCHEMA_PROBLEM_CODES,
    ]);
  });

  test.each([
    ['plain', 'schemaVersion', 'schemaVersion'],
    ['empty', '', ''],
    ['tilde', 'a~b', 'a~0b'],
    ['slash', 'a/b', 'a~1b'],
    ['slash then tilde', 'a/b~c', 'a~1b~0c'],
    ['tilde then slash', '~/', '~0~1'],
    ['slash then tilde adjacent', '/~', '~1~0'],
    ['multiple tildes and slashes', '~~//', '~0~0~1~1'],
  ])('escapes RFC 6901 segment: %s', (_, segment, expected) => {
    expect(escapePointerSegment(segment)).toBe(expected);
  });

  test.each([
    ['empty segments', [], ''],
    ['single key', ['schemaVersion'], '/schemaVersion'],
    ['empty key', [''], '/'],
    ['nested array index', ['requirements', 0, 'risk', 'level'], '/requirements/0/risk/level'],
    ['escaped path key', ['inputHashes', 'qa/features/a~1.yaml'], '/inputHashes/qa~1features~1a~01.yaml'],
  ])('joins RFC 6901 pointer: %s', (_, segments, expected) => {
    expect(joinPointer(segments)).toBe(expected);
  });
});

describe('identifiers', () => {
  const expectedPrefixes: Readonly<Record<IdKind, readonly string[]>> = {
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
  };

  test('matches the authoritative prefix table', () => {
    expect(ID_PREFIXES).toEqual(expectedPrefixes);
    expect(Object.keys(ID_PREFIXES)).toHaveLength(15);
  });

  const validSamples: readonly (readonly [IdKind, string])[] = [
    ['feature', 'FEAT-billing-coupon'],
    ['requirement', 'REQ-01'],
    ['requirement', 'SPEC-bill.01_a-Z'],
    ['risk', 'RISK-SPEC-bill-01'],
    ['model', 'MODEL-billing-coupon'],
    ['session', 'SES-billing-01'],
    ['defeater', 'DEF-bill-01'],
    ['exitCriterion', 'EXIT-01'],
    ['question', 'Q-a8f3c1'],
    ['incompleteness', 'INC-72b0e4'],
    ['defect', 'BUG-d41e9b'],
    ['decisionGate1', 'GATE1-billing-coupon'],
    ['decisionGate2', 'GATE2-billing-coupon'],
    ['decisionGate12', 'GATE12-billing-coupon'],
    ['result', 'RES-0001'],
    ['testCase', 'CASE-0001'],
  ];

  test('validates and classifies every prefix exclusively to its own kind', () => {
    const allKinds = Object.keys(expectedPrefixes) as IdKind[];
    expect(validSamples).toHaveLength(16);
    for (const [expectedKind, id] of validSamples) {
      expect(classifyId(id)).toBe(expectedKind);
      for (const kind of allKinds) {
        expect(isValidId(id, kind)).toBe(kind === expectedKind);
      }
    }
  });

  test.each(['FEAT-a', 'FEAT-0', 'FEAT-.', 'FEAT-_', 'FEAT--', 'GATE12-x', 'GATE1-2'])(
    'accepts minimal allowed body characters: %s',
    (id) => {
      expect(classifyId(id)).toBeDefined();
    },
  );

  test.each([
    '',
    'FEAT-',
    'REQ-',
    'SPEC-',
    'GATE1-',
    'GATE12-',
    'feat-billing',
    'FEATbilling',
    'FEAT-a b',
    'FEAT-a/b',
    'FEAT-a:b',
    'FEAT-請求',
    'FEAT-a\nb',
    'FEAT-a\n',
    ' FEAT-a',
    'FEAT-a ',
    'RULE-01',
    'ANC-01',
    'MR-01',
    'UNKNOWN-01',
  ])('rejects malformed or unknown identifier: %j', (value) => {
    expect(classifyId(value)).toBeUndefined();
    for (const kind of Object.keys(expectedPrefixes) as IdKind[]) {
      expect(isValidId(value, kind)).toBe(false);
    }
  });

  test('normalizes identifiers case-insensitively and derives risk IDs', () => {
    expect(normalizeId('SPEC-Bill-01')).toBe('spec-bill-01');
    expect(normalizeId('FEAT-Billing-Coupon')).toBe(normalizeId('feat-billing-coupon'));
    expect(riskIdFor('SPEC-bill-01')).toBe('RISK-SPEC-bill-01');
    expect(riskIdFor('REQ-01')).toBe('RISK-REQ-01');
    expect(classifyId(riskIdFor('SPEC-bill-01'))).toBe('risk');
  });
});

describe('date, timestamp, hash, and string validators', () => {
  const monthDays: readonly (readonly [string, number])[] = [
    ['01', 31],
    ['02', 28],
    ['03', 31],
    ['04', 30],
    ['05', 31],
    ['06', 30],
    ['07', 31],
    ['08', 31],
    ['09', 30],
    ['10', 31],
    ['11', 30],
    ['12', 31],
  ];

  test('validates exact day boundaries for all 12 months in a non-leap year', () => {
    expect(monthDays).toHaveLength(12);
    for (const [month, maxDay] of monthDays) {
      const last = String(maxDay).padStart(2, '0');
      const overflow = String(maxDay + 1).padStart(2, '0');
      expect(isIsoDate(`2027-${month}-01`)).toBe(true);
      expect(isIsoDate(`2027-${month}-${last}`)).toBe(true);
      expect(isIsoDate(`2027-${month}-00`)).toBe(false);
      expect(isIsoDate(`2027-${month}-${overflow}`)).toBe(false);
    }
  });

  test.each([
    ['divisible by 4 (leap)', '2028-02-29', true],
    ['divisible by 4 overflow', '2028-02-30', false],
    ['divisible by 400 (leap)', '2000-02-29', true],
    ['divisible by 100 not 400 (non-leap)', '2100-02-29', false],
    ['non-leap year', '2027-02-29', false],
    ['year 0000 (divisible by 400)', '0000-02-29', true],
  ])('handles Gregorian leap year rules: %s', (_, value, expected) => {
    expect(isIsoDate(value)).toBe(expected);
  });

  test.each([
    '',
    '2027-00-01',
    '2027-13-01',
    '2027-1-01',
    '2027-01-1',
    '27-01-01',
    '2027/01/01',
    '2027-01-01T00:00:00Z',
    ' 2027-01-01',
    '2027-01-01 ',
    '2027-01-01\n',
  ])('rejects invalid ISO date: %j', (value) => {
    expect(isIsoDate(value)).toBe(false);
  });

  test.each([
    '2027-01-15T00:00:00Z',
    '2027-12-31T23:59:59Z',
    '2027-01-15T09:00:00+09',
    '2027-01-15T09:00:00-05',
    '2027-01-15T09:00:00+00',
    '2027-01-15T09:00:00+00:00',
    '2027-01-15T09:00:00+09:00',
    '2027-01-15T09:00:00-00:01',
    '2027-01-15T09:00:00-00:30',
    '2027-01-15T09:00:00-01:00',
    '2027-01-15T09:00:00-05:30',
    '2027-01-15T09:00:00+23',
    '2027-01-15T09:00:00-23',
    '2028-02-29T23:59:59.999+23:59',
    '2027-01-15T09:00:00.5Z',
    '2027-01-15T09:00:00.123456-23:59',
    '2027-01-15T09:00Z',
    '2027-01-15T09:00+09',
    '2027-12-01T13:00+09:00',
    '2027-01-15T09:00-05:30',
  ])('accepts valid ISO timestamp with timezone: %s', (value) => {
    expect(isIsoTimestampWithTimezone(value)).toBe(true);
    expect(isRevisitAt(value)).toBe(true);
  });

  test.each([
    '',
    '2027-01-15',
    '2027-01-15T09:00:00',
    '2027-01-15T09:00',
    '2027-02-29T09:00:00Z',
    '2027-04-31T09:00:00+09:00',
    '2027-01-15T24:00:00Z',
    '2027-01-15T09:60:00Z',
    '2027-01-15T09:00:60Z',
    '2027-01-15T09:00:00-00',
    '2027-01-15T09:00:00-00:00',
    '2027-01-15T09:00:00+24',
    '2027-01-15T09:00:00-24',
    '2027-01-15T09:00:00+24:00',
    '2027-01-15T09:00:00-24:00',
    '2027-01-15T09:00:00+09:60',
    '2027-01-15T09:00:00-00:60',
    '2027-01-15T09:00:00+09:',
    '2027-01-15t09:00:00Z',
    '2027-01-15T09:00:00z',
    '2027-01-15 09:00:00Z',
    '2027-01-15T09:00:00.Z',
    '2027-01-15T09:00.5Z',
    '2027-01-15T09:00:00+0900',
    ' 2027-01-15T09:00:00Z',
    '2027-01-15T09:00:00Z ',
  ])('rejects invalid ISO timestamp with timezone: %j', (value) => {
    expect(isIsoTimestampWithTimezone(value)).toBe(false);
  });

  test('validates revisitAt for dates, timestamps with timezone, and invalid values', () => {
    expect(isRevisitAt('2027-03-31')).toBe(true);
    expect(isRevisitAt('2028-02-29')).toBe(true);
    expect(isRevisitAt('2027-01-15T09:00:00+09:00')).toBe(true);
    expect(isRevisitAt('2027-01-15T09:00:00')).toBe(false);
    expect(isRevisitAt('2027-02-29')).toBe(false);
    expect(isRevisitAt('')).toBe(false);
    expect(isRevisitAt('   ')).toBe(false);
  });

  test('validates lowercase 64-character SHA-256 hex strings', () => {
    expect(isSha256Hex('0'.repeat(64))).toBe(true);
    expect(isSha256Hex('0123456789abcdef'.repeat(4))).toBe(true);
    expect(isSha256Hex('0'.repeat(63))).toBe(false);
    expect(isSha256Hex('0'.repeat(65))).toBe(false);
    expect(isSha256Hex(`A${'0'.repeat(63)}`)).toBe(false);
    expect(isSha256Hex(`g${'0'.repeat(63)}`)).toBe(false);
    expect(isSha256Hex(` ${'0'.repeat(64)}`)).toBe(false);
    expect(isSha256Hex(`${'0'.repeat(64)} `)).toBe(false);
    expect(isSha256Hex('')).toBe(false);
  });

  test('validates non-blank strings including Unicode White_Space and BOM', () => {
    expect(isNonBlankString('a')).toBe(true);
    expect(isNonBlankString(' a ')).toBe(true);
    expect(isNonBlankString('0')).toBe(true);
    expect(isNonBlankString('\u0085a')).toBe(true);
    expect(isNonBlankString('')).toBe(false);
    expect(isNonBlankString(' ')).toBe(false);
    expect(isNonBlankString('   ')).toBe(false);
    expect(isNonBlankString('\t\n\r ')).toBe(false);
    expect(isNonBlankString('\u0085')).toBe(false);
    expect(isNonBlankString('\uFEFF')).toBe(false);
    expect(isNonBlankString(' \u0085\uFEFF\u3000 ')).toBe(false);
  });
});

test('orders timestamps by the full instant including fractional milliseconds and offsets', () => {
  const moment = '0007-02-03T04:05:06.123401Z';
  expect(compareTimestamps(moment, '0007-02-03T13:05:06.1234010+09')).toBe(0);
  expect(compareTimestamps('0007-02-03T13:05:06.1234010+09', moment)).toBe(0);
  expect(compareTimestamps(moment, '0007-02-03T00:35:06.123401-03:30')).toBe(0);
  expect(compareTimestamps(moment, '0007-02-03T04:05:06.1234Z')).toBeGreaterThan(0);
  expect(compareTimestamps('0007-02-03T04:05:06.1234Z', moment)).toBeLessThan(0);
  expect(compareTimestamps('0007-02-03T04:05:06.123401Z', '0007-02-03T04:05:06.12341Z')).toBeLessThan(0);
  expect(compareTimestamps('2026-01-01T00:00Z', '2025-12-31T23:59:59.999999Z')).toBeGreaterThan(0);
  expect(compareTimestamps('2025-12-31T23:59:59.999Z', '2026-01-01T00:00Z')).toBeLessThan(0);
});

test.each([
  '2026-02-30T00:00Z',
  '2026-03-01T00:00:00-00:00',
  '2026-03-01',
  '2026-03-01T00:00',
  'invalid',
])('rejects an invalid timestamp on either side of a comparison: %j', (invalid) => {
  const valid = '2026-03-02T00:00Z';
  expect(() => compareTimestamps(invalid, valid)).toThrow(new RangeError('日時が正しくありません。'));
  expect(() => compareTimestamps(valid, invalid)).toThrow(new RangeError('日時が正しくありません。'));
});

test('does not coerce arrays to timestamps', () => {
  const valid = '2026-03-01T00:00Z';
  const array = [valid] as unknown as string;
  expect(() => compareTimestamps(array, valid)).toThrow(RangeError);
  expect(() => compareTimestamps(valid, array)).toThrow(RangeError);
});
