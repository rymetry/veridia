import { TextDecoder, types } from 'node:util';
import { isExactSafeIntegerSource, OperationError, readInputFile } from '@veridia/core';
import type { CliContext } from './command.ts';

export type JsonSource = 'stdin' | { readonly file: string } | { readonly inline: string };
export type JsonInputOptions = { readonly strictInteger?: boolean };

function invalidInput(cause: unknown): OperationError {
  return new OperationError('USAGE', '入力には UTF-8 の JSON を指定してください。', {}, { cause });
}

export async function readJsonInput(
  context: Pick<CliContext, 'cwd' | 'stdin'>,
  source: JsonSource,
  options?: JsonInputOptions,
): Promise<unknown> {
  const chunks = source === 'stdin'
    ? context.stdin
    : ['file' in source ? await readInputFile(context.cwd, source.file) : source.inline];
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let text: string | OperationError = '';
  try {
    for await (const chunk of chunks) {
      if (typeof chunk !== 'string' && !types.isUint8Array(chunk)) {
        throw new TypeError('標準入力には文字列か Uint8Array が必要です。');
      }
      // 途中で不正なバイト列を見つけても、後続の読み取り失敗を優先する。
      if (text instanceof OperationError) continue;
      try {
        text += typeof chunk === 'string'
          ? decoder.decode() + chunk
          : decoder.decode(chunk, { stream: true });
      } catch (cause) {
        text = invalidInput(cause);
      }
    }
  } catch (cause) {
    throw new OperationError('READ_FAILED', '標準入力を読み取れませんでした。', {}, { cause });
  }
  if (text instanceof OperationError) throw text;
  try {
    text += decoder.decode();
    if (!text.isWellFormed()) throw new TypeError('入力に孤立サロゲートがあります。');
    return JSON.parse(text, options?.strictInteger
      ? (_key, value: unknown, meta: { readonly source?: string } = {}) =>
        typeof value === 'number' && !(typeof meta.source === 'string' && isExactSafeIntegerSource(meta.source))
          ? Number.NaN : value
      : undefined);
  } catch (cause) {
    throw invalidInput(cause);
  }
}
