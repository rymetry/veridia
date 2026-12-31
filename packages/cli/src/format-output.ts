import type { WorkspaceWarning } from '@veridia/core';

const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g;

function escapeControlChar(char: string): string {
  if (char === '\n') return '\\n';
  if (char === '\r') return '\\r';
  if (char === '\t') return '\\t';
  return `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
}

export function sanitizeTextField(value: string): string {
  return value.replace(CONTROL_CHARS, escapeControlChar);
}

export function formatWarning(warning: WorkspaceWarning): string {
  const { path, line, code, id, feature, status, revisitAt, message } = warning;
  return [
    '警告',
    `${path}:${line}`,
    code,
    id,
    feature,
    status,
    revisitAt,
    message,
  ].map(sanitizeTextField).join('\t');
}
