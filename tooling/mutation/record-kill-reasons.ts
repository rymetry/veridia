import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach } from 'vitest';
import { formatKillRecords, KILL_REASONS_FILE } from './kill-reasons.ts';

const repository = fileURLToPath(new URL('../../', import.meta.url));

// mutator の報告には、テストがどの例外で落ちたかが残らない。
afterEach(({ task }) => {
  const { active } = (globalThis as { __mutator__?: { active: string | null } }).__mutator__ ?? {};
  const errors = task.result?.errors ?? [];
  if (!active || errors.length === 0) return;
  const file = relative(repository, task.file.filepath).replaceAll('\\', '/');
  const record = {
    mutant: active,
    test: `${file}#${task.fullTestName}`,
    errors: errors.map(({ name }) => name ?? ''),
  };
  mkdirSync(dirname(KILL_REASONS_FILE), { recursive: true });
  appendFileSync(KILL_REASONS_FILE, formatKillRecords([record]));
});
