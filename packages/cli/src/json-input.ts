import { TextDecoder } from 'node:util';
import { OperationError, readInputFile } from '@veridia/core';
import type { CliContext } from './command.ts';

type JsonSource = 'stdin' | { readonly file: string } | { readonly inline: string };

export async function readJsonInput(
  context: Pick<CliContext, 'cwd' | 'stdin'>,
  source: JsonSource,
): Promise<unknown> {
  let chunks: (string | Uint8Array)[];
  if (source === 'stdin') {
    try {
      chunks = await context.stdin.toArray();
    } catch (cause) {
      throw new OperationError('READ_FAILED', '標準入力を読み取れませんでした。', {}, { cause });
    }
  } else if ('file' in source) {
    chunks = [await readInputFile(context.cwd, source.file)];
  } else {
    chunks = [source.inline];
  }
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let text = '';
    for (const chunk of chunks) {
      text += typeof chunk === 'string'
        ? decoder.decode() + chunk
        : decoder.decode(chunk, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (cause) {
    throw new OperationError('USAGE', '入力には UTF-8 の JSON を指定してください。', {}, { cause });
  }
}
