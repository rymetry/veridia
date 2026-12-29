import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { findRepository } from '../find-repository.ts';

test('a repository is searched for from where a link leads, not from where it is', () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'places-')));
  for (const path of ['repository/.git', 'repository/child', 'outside']) {
    mkdirSync(join(root, path), { recursive: true });
  }
  symlinkSync(join(root, 'repository/child'), join(root, 'into'), 'junction');
  symlinkSync(join(root, 'outside'), join(root, 'repository/out-of'), 'junction');
  const repository = join(root, 'repository/.git');
  expect(findRepository(join(root, 'repository/child'))).toBe(repository);
  expect(findRepository(join(root, 'into'))).toBe(repository);
  expect(findRepository(join(root, 'outside'))).toBeUndefined();
  expect(findRepository(join(root, 'repository/out-of'))).toBeUndefined();
});
