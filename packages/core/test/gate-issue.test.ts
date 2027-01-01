import { expect, test } from 'vitest';
import { GATE_ISSUE_CODES } from '../src/gate-issue.ts';

test('exposes distinct machine-readable codes for stale, drifting and unreadable inputs', () => {
  expect(GATE_ISSUE_CODES).toEqual(expect.arrayContaining([
    'inputs_changed', 'prerequisite_changed', 'baseline_changed',
    'environment_unknown', 'paths_unknown', 'code_unavailable',
  ]));
  expect(new Set(GATE_ISSUE_CODES).size).toBe(GATE_ISSUE_CODES.length);
  for (const code of GATE_ISSUE_CODES) expect(code).toMatch(/^[a-z]+[a-z0-9_]*$/);
});
