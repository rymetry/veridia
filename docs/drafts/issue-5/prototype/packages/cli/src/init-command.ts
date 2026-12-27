import {initializeWorkspace, inspectGitSettings, type GitSettings, type GitSettingState} from '@veridia/core';
import {SCHEMA_VERSION} from '@veridia/schema';
import type {Command} from './command.ts';
const describe = (name: string, state: GitSettingState) => ({effective: [], overridden: [`${name}が、既存の Git の指定に打ち消されています。`], unverified: [`${name}が効いているかを、Git で確かめられませんでした。`]})[state];
const warningsOf = ({cacheIgnored, generatedCollapsed, bytesPreserved}: GitSettings): string[] => [
  ...describe('.veridia/ を Git に載せない設定', cacheIgnored),
  ...describe('qa/generated/ を PR で折りたたむ設定', generatedCollapsed),
  ...describe('qa/ の改行を変えない設定', bytesPreserved),
];
export const initCommand: Command = async ({cwd, env}) => {
  const files = await initializeWorkspace(cwd, Buffer.from(`schemaVersion: ${SCHEMA_VERSION}\n`));
  const git = await inspectGitSettings(cwd, env);
  const warnings = warningsOf(git);
  return {exitCode: 0, data: {files, git, warnings}, text: [...files.map(({path, status}) => `${status}\t${path}`), ...warnings.map((text) => `警告\t${text}`)].join('\n')};
};
