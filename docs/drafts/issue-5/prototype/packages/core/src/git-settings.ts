import {execFile} from 'node:child_process';
import {PROJECT_FILE} from './layout.ts';
/** effective: 調べた例のすべてで効いている。overridden: 利用者の指定が打ち消している。unverified: Git で確かめられない。 */
export type GitSettingState = 'effective' | 'overridden' | 'unverified';
export type GitSettings = {readonly cacheIgnored: GitSettingState; readonly generatedCollapsed: GitSettingState; readonly bytesPreserved: GitSettingState};
// 実際に作られるファイルの例。拡張子ごとの利用者の指定が打ち消していないかを見る。
const CACHE = ['.veridia/index.sqlite', '.veridia/index.sqlite-wal', '.veridia/index.sqlite-shm'];
const GENERATED = ['qa/generated/proofs/example.proof.json', 'qa/generated/briefs/example.brief.md', 'qa/generated/specs/example.scenarios.md'];
const SOURCES = [PROJECT_FILE, 'qa/features/example.yaml', 'qa/exploratory/example.md'];
export async function inspectGitSettings(cwd: string, env: Readonly<Record<string, string | undefined>>): Promise<GitSettings> {
  // Hook から呼ばれると、別のリポジトリを指す変数が残っていることがある。
  const clean = Object.fromEntries(Object.entries(env).filter(([name]) => !name.toUpperCase().startsWith('GIT_')));
  const git = (...args: string[]) => new Promise<{code: number | string | null | undefined; fields: string[]}>((resolve) => {
    execFile('git', args, {cwd, env: clean}, (error, out) => resolve({code: error ? error.code : 0, fields: out.split(/[\0\n]/).slice(0, -1)}));
  });
  const attribute = async (name: string, wanted: string, paths: readonly string[]): Promise<GitSettingState> => {
    const {code, fields} = await git('check-attr', '-z', name, '--', ...paths);
    if (code !== 0) return 'unverified';
    // パス、属性名、値の3つ組で並ぶ。
    return paths.every((_, index) => fields[index * 3 + 2] === wanted) ? 'effective' : 'overridden';
  };
  const ignored = await git('check-ignore', '--no-index', ...CACHE);
  // 一度追跡されたファイルは、無視の指定があっても追跡され続ける。
  const tracked = await git('ls-files', '-z', '--', '.veridia');
  return {
    cacheIgnored: (ignored.code !== 0 && ignored.code !== 1) || tracked.code !== 0 ? 'unverified' : ignored.fields.length === CACHE.length && tracked.fields.length === 0 ? 'effective' : 'overridden',
    generatedCollapsed: await attribute('linguist-generated', 'true', GENERATED),
    bytesPreserved: await attribute('text', 'unset', [...SOURCES, ...GENERATED]),
  };
}
