import { expect, test } from 'vitest';
import { isRevisitAtDue, isRiskLevel, isValidDecisionIdForGate, GATE_KINDS } from '../src/index.ts';

test.each([
  ['2027-01-15', '2027-01-15T00:00:00Z'],
  ['2027-01-15T00:00Z', '2027-01-15T00:00:00Z'],
  ['2027-01-15T09:00:00+09', '2027-01-15T00:00:00Z'],
  ['2027-01-15T09:00:00+00', '2027-01-15T09:00:00Z'],
  ['2027-01-15T09:30:03.40+09:30', '2027-01-15T00:00:03.400Z'],
  ['2027-01-14T21:30:03.4-02:30', '2027-01-15T00:00:03.400Z'],
  ['2027-01-14T23:30-00:30', '2027-01-15T00:00:00Z'],
  ['0000-02-29', '0000-02-29T00:00:00Z'],
  ['0099-11-30T23:59:58.123000Z', '0099-11-30T23:59:58.123Z'],
  ['1969-12-31T23:59:59.99900001Z', '1970-01-01T00:00:00Z'],
  ['2027-01-15T00:00:00.0009Z', '2027-01-15T00:00:00.001Z'],
  ['2027-01-15T00:00:00.120000000001Z', '2027-01-15T00:00:00.121Z'],
])('first becomes due at the first whole millisecond on or after %s', (value, first) => {
  const deadline = Date.parse(first);
  expect([-1, 0, 1].map((offset) => isRevisitAtDue(value, deadline + offset))).toEqual([
    false, true, true,
  ]);
});

test.each(['2027-02-29', '2027-01-01T00:00', '2027-01-01T00:00-00', '2027-01-14T21:30:03.4-0230'])(
  'rejects an invalid deadline %j',
  (value) => {
    expect(() => isRevisitAtDue(value, 0)).toThrow(new RangeError('再評価期限が正しくありません。'));
  },
);

test('rejects a non-string deadline even when coercible to a valid date', () => {
  expect(() => isRevisitAtDue(['2027-01-01'] as unknown as string, 0)).toThrow(RangeError);
});

test.each([NaN, Infinity, 0.1, Number.MAX_SAFE_INTEGER + 1, '0'])('rejects invalid clock %s', (now) => {
  expect(() => isRevisitAtDue('2027-01-01', now as number)).toThrow(new RangeError('基準時刻が正しくありません。'));
});

test('accepts only the ID prefix for each gate and known risk levels', () => {
  expect(GATE_KINDS.map((gate) =>
    ['GATE1-a', 'GATE2-b', 'GATE12-c', 'GATE1-'].filter((id) => isValidDecisionIdForGate(id, gate)),
  )).toEqual([['GATE1-a'], ['GATE2-b'], ['GATE12-c']]);
  expect(['Low', 'Medium', 'High', 'high', 'constructor', {}, undefined].filter(isRiskLevel))
    .toEqual(['Low', 'Medium', 'High']);
});
