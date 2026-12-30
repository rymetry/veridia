import { expect, test } from 'vitest';
import { parseDesign, parseProject, SCHEMA_VERSION, type Parsed } from '../src/index.ts';

// 診断を一度の関数呼び出しの引数に展開すると Node.js の上限を超える件数。
const ITEM_COUNT = 130_000;

function expectInvalidItems(result: Parsed<unknown>, arrayPointer: string): void {
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.problems).toHaveLength(ITEM_COUNT);
  const firstMismatch = result.problems.findIndex(
    (problem, index) =>
      problem.code !== 'invalid_value' ||
      problem.pointer !== `${arrayPointer}/${index}` ||
      problem.message.trim() === '',
  );
  expect(firstMismatch).toBe(-1);
}

test('parseDesign reports every invalid requirement in input order for a large array', () => {
  const result = parseDesign({
    schemaVersion: SCHEMA_VERSION,
    designModes: [
      {
        mode: 'formal-z3-mr',
        id: 'MODEL-a',
        requirements: Array<number>(ITEM_COUNT).fill(1),
        risks: ['RISK-REQ-a'],
      },
    ],
  });
  expectInvalidItems(result, '/designModes/0/requirements');
});

test('parseProject reports every invalid URL in input order for a large nested array', () => {
  const result = parseProject({
    schemaVersion: SCHEMA_VERSION,
    valueProfile: {
      impact: { '1': '軽微', '2': '小', '3': '中', '4': '大', '5': '重大' },
    },
    allowedEnvironments: [{ key: 'staging', urls: Array<number>(ITEM_COUNT).fill(1) }],
    commonAssumptions: [],
    exitCriteria: [],
  });
  expectInvalidItems(result, '/allowedEnvironments/0/urls');
});
