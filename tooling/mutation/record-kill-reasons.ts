import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll } from 'vitest';
import { findRepeated, formatKillRecords, KILL_REASONS_FILE, namesOf } from './kill-reasons.ts';

const repository = fileURLToPath(new URL('../../', import.meta.url));

type Task = { readonly type: string; readonly fullTestName: string; readonly tasks?: Task[] };
const testNamesIn = ({ type, fullTestName, tasks = [] }: Task): readonly string[] =>
  type === 'test' ? [fullTestName] : tasks.flatMap(testNamesIn);

beforeAll(({}, file) => {
  const repeated = findRepeated(testNamesIn(file as Task));
  if (repeated.length > 0) throw new Error(`同じ名前のテストがあります: ${repeated.join(', ')}`);
});

// mutator の報告には、テストがどの例外で落ちたかが残らない。
afterEach(({ task }) => {
  const { active } = (globalThis as { __mutator__?: { active: string | null } }).__mutator__ ?? {};
  const errors = task.result?.errors ?? [];
  if (!active || errors.length === 0) return;
  const file = relative(repository, task.file.filepath).replaceAll('\\', '/');
  const record = {
    mutant: active,
    test: `${file}#${task.fullTestName}`,
    errors: errors.map(namesOf),
  };
  mkdirSync(dirname(KILL_REASONS_FILE), { recursive: true });
  appendFileSync(KILL_REASONS_FILE, formatKillRecords([record]));
});
