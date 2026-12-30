import { checkWorkspace, openArtifactReader, type Diagnostic, type FileCounts } from '@veridia/core';
import type { Command } from './command.ts';

const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g;

function escapeControlChar(char: string): string {
  if (char === '\n') return '\\n';
  if (char === '\r') return '\\r';
  if (char === '\t') return '\\t';
  return `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
}

function sanitizeTextField(value: string): string {
  return value.replace(CONTROL_CHARS, escapeControlChar);
}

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
