import {initializeWorkspace, WorkspaceFiles} from '@veridia/core';
import {SCHEMA_VERSION} from '@veridia/schema';
import type {Command} from './command.ts';
export const initCommand: Command = async (context) => {
  const files = await WorkspaceFiles.open(context.cwd);
  const report = await initializeWorkspace(files, Buffer.from(`schemaVersion: ${SCHEMA_VERSION}\n`));
  return {exitCode: 0, data: report, text: report.entries.map(({path, status}) => `${status}\t${path}`).join('\n')};
};
