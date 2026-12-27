import {
  initializeWorkspace,
  inspectGitSettings,
  type GitSettings,
  type GitSettingState,
} from '@veridia/core';
import { SCHEMA_VERSION } from '@veridia/schema';
import type { Command } from './command.ts';

const SETTING_NAMES: readonly (readonly [keyof GitSettings, string])[] = [
  ['localFilesIgnored', '.veridia/ と一時ファイルを Git に載せない設定'],
  ['artifactsIncluded', 'qa/ の成果物と Git の設定ファイルを Git に載せること'],
  ['generatedCollapsed', 'qa/generated/ を PR で折りたたむ設定'],
  ['bytesPreserved', 'qa/ の成果物の中身を Git に変えさせない設定'],
];

const RETRY_ADVICE =
  'Git で確かめられるようにしてから、もう一度 init を実行してください。改行の設定は、確かめられたときだけ足します。';

function warningsFor(name: string, state: GitSettingState): readonly string[] {
  switch (state) {
    case 'effective':
      return [];
    case 'overridden':
      return [`${name}が、既存の Git の指定に打ち消されています。`];
    case 'unverified':
      return [`${name}が効いているかを、Git で確かめられませんでした。`];
  }
}

export const initCommand: Command = async ({ cwd, env }) => {
  const files = await initializeWorkspace(
    cwd,
    env,
    Buffer.from(`schemaVersion: ${SCHEMA_VERSION}\n`),
  );
  const git = await inspectGitSettings(cwd, env);
  const warnings = [
    ...SETTING_NAMES.flatMap(([key, name]) => warningsFor(name, git[key])),
    ...(Object.values(git).includes('unverified') ? [RETRY_ADVICE] : []),
  ];
  const lines = [
    ...files.map(({ path, status }) => `${status}\t${path}`),
    ...warnings.map((warning) => `警告\t${warning}`),
  ];
  return { exitCode: 0, data: { files, git, warnings }, text: lines.join('\n') };
};
