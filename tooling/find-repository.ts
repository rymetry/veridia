import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** directory か、その上にある .git のパス。リンクなら、その先から探す。 */
export function findRepository(directory: string): string | undefined {
  const path = realpathSync.native(directory);
  const repository = join(path, '.git');
  if (existsSync(repository)) return repository;
  return dirname(path) === path ? undefined : findRepository(dirname(path));
}
