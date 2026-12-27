import {initializeWorkspace, inspectGitSettings, type GitSettings, type GitSettingState} from '@veridia/core';
import {SCHEMA_VERSION} from '@veridia/schema';
import type {Command} from './command.ts';
const describe = (name: string, state: GitSettingState) => ({effective: [], overridden: [`${name}が、既存の Git の指定に打ち消されています。`], unverified: [`${name}が効いているかを、Git で確かめられませんでした。`]})[state];
const warningsOf = ({localFilesIgnored, artifactsIncluded, generatedCollapsed, bytesPreserved}: GitSettings): string[] => [
  ...describe('.veridia/ と一時ファイルを Git に載せない設定', localFilesIgnored),
  ...describe('qa/ の成果物と Git の設定ファイルを Git に載せること', artifactsIncluded),
  ...describe('qa/generated/ を PR で折りたたむ設定', generatedCollapsed),
  ...describe('qa/ の成果物の中身を Git に変えさせない設定', bytesPreserved),
];
export const initCommand: Command = async ({cwd, env}) => {
  const files = await initializeWorkspace(cwd, env, Buffer.from(`schemaVersion: ${SCHEMA_VERSION}\n`));
  const git = await inspectGitSettings(cwd, env);
  const warnings = warningsOf(git);
  return {exitCode: 0, data: {files, git, warnings}, text: [...files.map(({path, status}) => `${status}\t${path}`), ...warnings.map((text) => `警告\t${text}`)].join('\n')};
};
