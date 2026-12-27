import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { initializeWorkspace } from '../../packages/core/src/index.ts';
import { workspaceWith } from '../../packages/core/test/workspace.ts';

test('stress', { timeout: 600_000 }, async () => {
  const failures: Record<string, number> = {};
  for (let round = 0; round < 1500; round += 1) {
    const root = await workspaceWith({ '.gitignore': 'mine\n' });
    const run = () => initializeWorkspace(root, { PATH: root }, Buffer.from('schemaVersion: 1\n'));
    for (const result of await Promise.allSettled([run(), run(), run()])) {
      if (result.status === 'fulfilled') continue;
      const cause = result.reason.cause?.cause ?? result.reason.cause ?? result.reason;
      const key = `${result.reason.message} / ${String(cause.message)
        .replaceAll(/'[^']*[\\/]/g, "'")
        .replaceAll(/[\da-f-]{36}/g, '*')}`;
      failures[key] = (failures[key] ?? 0) + 1;
    }
    const text = await readFile(join(root, '.gitignore'), 'utf8');
    if (!/\nmine\n$/.test(text)) failures['not written'] = (failures['not written'] ?? 0) + 1;
  }
  expect(failures).toEqual({});
});
