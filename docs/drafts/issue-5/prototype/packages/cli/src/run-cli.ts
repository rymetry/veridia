import {parseArgs} from 'node:util';
import type {Writable} from 'node:stream';
import {OperationError} from '@veridia/core';
import type {CliContext, Command} from './command.ts';
import {initCommand} from './init-command.ts';

const commands: ReadonlyMap<string, Command> = new Map([['init', initCommand]]);
const EXIT_USAGE = 2;
const EXIT_FAILURE = 3;
type Streams = Pick<CliContext, 'stdout' | 'stderr'>;

/** 例外を投げない。どの失敗も終了コードで返す。 */
export async function runCli(argv: readonly string[], context: CliContext): Promise<number> {
  const json = argv.includes('--json');
  let name: string | null = null;
  try {
    const parsed = parse(argv);
    name = parsed.name;
    const {exitCode, data, text} = await parsed.command(context);
    const sent = await send(context.stdout, json ? JSON.stringify({ok: exitCode === 0, command: name, data}) : text);
    return sent ? exitCode : EXIT_FAILURE;
  } catch (error) {
    return reportFailure(error, {json, command: name}, context);
  }
}

export async function reportFailure(error: unknown, {json, command}: {json: boolean; command: string | null}, streams: Streams): Promise<number> {
  const known = error instanceof OperationError;
  const code = known ? error.code : 'INTERNAL';
  const message = error instanceof Error ? error.message : String(error);
  const sent = json
    ? await send(streams.stdout, JSON.stringify({ok: false, command, error: {code, message, details: known ? error.details : {}}}))
    : await send(streams.stderr, `${code}: ${message}`);
  return sent && code === 'USAGE' ? EXIT_USAGE : EXIT_FAILURE;
}

function parse(argv: readonly string[]): {name: string; command: Command} {
  let positionals: string[];
  try {
    ({positionals} = parseArgs({args: [...argv], options: {json: {type: 'boolean'}}, allowPositionals: true, strict: true}));
  } catch (error) {
    throw new OperationError('USAGE', error instanceof Error ? error.message : String(error));
  }
  const [name, ...rest] = positionals;
  const command = name === undefined ? undefined : commands.get(name);
  if (name === undefined || command === undefined || rest.length > 0) throw new OperationError('USAGE', '使い方: init [--json]');
  return {name, command};
}

function send(stream: Writable, text: string): Promise<boolean> {
  // 前の失敗で止まった出力先は、書いてもコールバックを呼ばないことがある。
  if (!stream.writable) return Promise.resolve(false);
  return new Promise((resolve) => {
    const failed = () => resolve(false);
    stream.on('error', failed);
    try {
      stream.write(`${text}\n`, (error) => {
        // 失敗のときは外さない。error イベントはこのコールバックの後に届く。
        if (!error) stream.off('error', failed);
        resolve(!error);
      });
    } catch {
      // 書き込みがその場で例外を投げる出力先。理由を伝える先がないので、終了コードだけで知らせる。
      stream.off('error', failed);
      resolve(false);
    }
  });
}
