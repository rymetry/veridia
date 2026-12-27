import {execFile} from 'node:child_process';
/** effective: 効いている。overridden: 利用者の指定が打ち消している。unverified: Git で確かめられない。 */
export type GitSettingState = 'effective' | 'overridden' | 'unverified';
export async function inspectGitSettings(cwd: string, env: Readonly<Record<string, string | undefined>>): Promise<{cacheIgnored: GitSettingState; generatedCollapsed: GitSettingState}> {
  // Hook から呼ばれると、別のリポジトリを指す変数が残っていることがある。
  const clean = Object.fromEntries(Object.entries(env).filter(([name]) => !name.toUpperCase().startsWith('GIT_')));
  const git = (...args: string[]) => new Promise<{code: number | string | null | undefined; out: string}>((resolve) => {
    execFile('git', args, {cwd, env: clean}, (error, out) => resolve({code: error ? error.code : 0, out}));
  });
  const ignored = await git('check-ignore', '--no-index', '--quiet', '.veridia/index.sqlite');
  const attribute = await git('check-attr', '-z', 'linguist-generated', '--', 'qa/generated/briefs/example.brief.md');
  return {
    cacheIgnored: ignored.code === 0 ? 'effective' : ignored.code === 1 ? 'overridden' : 'unverified',
    generatedCollapsed: attribute.code !== 0 ? 'unverified' : attribute.out.split('\0')[2] === 'true' ? 'effective' : 'overridden',
  };
}
