import { checkWorkspaceWithIndex, type Diagnostic, type FileCounts } from '@veridia/core';
import type { CliContext, CommandOptions, CommandResult } from './command.ts';
import { formatWarning, sanitizeTextField } from './format-output.ts';

function formatSummary(checked: FileCounts): string {
  return [
    '検査件数',
    `project=${checked.project} features=${checked.features} exploratory=${checked.exploratory} questions=${checked.questions} defects=${checked.defects} incompleteness=${checked.incompleteness} decisions=${checked.decisions}`,
  ].join('\t');
}

function formatDiagnostic({ path, line, code, pointer, message }: Diagnostic): string {
  const safePath = sanitizeTextField(path);
  const location = line === null ? safePath : `${safePath}:${line}`;
  return `${location}\t${code}\t${sanitizeTextField(pointer)}\t${sanitizeTextField(message)}`;
}

export async function checkCommand(
  { cwd, env, now }: CliContext,
  options?: CommandOptions & { readonly scope?: string },
): Promise<CommandResult> {
  const data = await checkWorkspaceWithIndex(cwd, { scope: options?.scope, now: now(), env });
  const { checked, diagnostics, warnings } = data;
  const lines = [
    formatSummary(checked),
    ...diagnostics.map(formatDiagnostic),
    ...warnings.map(formatWarning),
  ];
  return {
    exitCode: diagnostics.length === 0 ? 0 : 1,
    data,
    text: lines.join('\n'),
  };
}
