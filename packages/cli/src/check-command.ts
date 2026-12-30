import { checkWorkspace, openArtifactReader, type Diagnostic, type FileCounts } from '@veridia/core';
import type { Command } from './command.ts';

function formatSummary(checked: FileCounts): string {
  return [
    '検査件数',
    `project=${checked.project} features=${checked.features} exploratory=${checked.exploratory} questions=${checked.questions} defects=${checked.defects} incompleteness=${checked.incompleteness} decisions=${checked.decisions}`,
  ].join('\t');
}

function formatDiagnostic({ path, line, code, pointer, message }: Diagnostic): string {
  const location = line === null ? path : `${path}:${line}`;
  return `${location}\t${code}\t${pointer}\t${message}`;
}

export const checkCommand: Command = async ({ cwd }) => {
  const reader = await openArtifactReader(cwd);
  const { checked, diagnostics } = await checkWorkspace(reader);
  const lines = [formatSummary(checked), ...diagnostics.map(formatDiagnostic)];
  return {
    exitCode: diagnostics.length === 0 ? 0 : 1,
    data: { checked, diagnostics },
    text: lines.join('\n'),
  };
};
