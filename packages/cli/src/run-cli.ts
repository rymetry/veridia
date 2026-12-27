import { finished, type Writable } from 'node:stream';
import { parseArgs, promisify } from 'node:util';
import { OperationError, type ErrorDetails } from '@veridia/core';
import type { CliContext, Command } from './command.ts';
import { initCommand } from './init-command.ts';

const EXIT_USAGE = 2;
const EXIT_FAILURE = 3;

type NamedCommand = { readonly name: string; readonly run: Command };
type Streams = Pick<CliContext, 'stdout' | 'stderr'>;
type WriteCallback = (error?: Error | null) => void;
type Request = { readonly json: boolean; readonly command: string | null };

/** コマンドの表から CLI を作る。できた CLI は例外を投げず、どの失敗も終了コードで返す。 */
export function createCli(commands: readonly NamedCommand[]) {
  return async (argv: readonly string[], context: CliContext): Promise<number> => {
    const json = argv.includes('--json');
    let command: string | null = null;
    try {
      const { name, run } = selectCommand(commands, argv);
      command = name;
      const { exitCode, data, text } = await run(context);
      const output = json ? JSON.stringify({ ok: exitCode === 0, command, data }) : text;
      return (await send(context.stdout, output)) ? exitCode : EXIT_FAILURE;
    } catch (error) {
      return reportFailure(error, { json, command }, context);
    }
  };
}

export const runCli = createCli([{ name: 'init', run: initCommand }]);

/** 失敗を伝えて、終了コードを返す。伝えられなければ、使い方の誤りでも EXIT_FAILURE にする。 */
export async function reportFailure(
  error: unknown,
  { json, command }: Request,
  { stdout, stderr }: Streams,
): Promise<number> {
  const known = error instanceof OperationError;
  const code = known ? error.code : 'INTERNAL';
  const message = error instanceof Error ? error.message : String(error);
  const details: ErrorDetails = known ? error.details : {};
  const lines = [
    `${code}: ${message}`,
    ...(details.applied ?? []).map((path) => `書き込み済み\t${path}`),
    ...(details.leftovers ?? []).map((path) => `消せずに残ったもの\t${path}`),
  ];
  const sent = json
    ? await send(stdout, JSON.stringify({ ok: false, command, error: { code, message, details } }))
    : await send(stderr, lines.join('\n'));
  return sent && code === 'USAGE' ? EXIT_USAGE : EXIT_FAILURE;
}

function selectCommand(commands: readonly NamedCommand[], argv: readonly string[]): NamedCommand {
  const positionals = parsePositionals(argv);
  const command = commands.find(({ name }) => name === positionals[0]);
  if (!command || positionals.length > 1) {
    const names = commands.map(({ name }) => name).join('|');
    throw new OperationError('USAGE', `使い方: veridia ${names} [--json]`);
  }
  return command;
}

function parsePositionals(argv: readonly string[]): readonly string[] {
  try {
    const options = { json: { type: 'boolean' } } as const;
    return parseArgs({ args: [...argv], options, allowPositionals: true }).positionals;
  } catch (error) {
    throw new OperationError('USAGE', error instanceof Error ? error.message : String(error));
  }
}

/** 書けたかどうかを返す。出力先の失敗を、異常終了にしない。 */
async function send(stream: Writable, text: string): Promise<boolean> {
  // 前の失敗で止まった出力先は、書いてもコールバックを呼ばないことがある。
  if (!stream.writable) return false;
  // 書いている途中で破棄された出力先も、コールバックを呼ばない。
  const closed = Promise.withResolvers<never>();
  const stopWatching = finished(stream, closed.reject);
  // mutator-disable-next-line ArrowFunction, CallExpression: 書き込まない誤りは、時間切れとしてしか現れない。
  const write = promisify((line: string, done: WriteCallback) => stream.write(line, done));
  try {
    await Promise.race([write(`${text}\n`), closed.promise]);
    return true;
  } catch {
    // 理由を伝える先がないので、終了コードだけで知らせる。
    // その場で例外を投げた出力先は、書けるように見えたまま止まっている。閉じて、次の実行を待たせない。
    stream.destroy();
    return false;
  } finally {
    // 閉じた出力先からは、後で error イベントが届くことがある。受け手がいないとプロセスが落ちるので、見張り続ける。
    // process.stdout は閉じても書ける状態に戻る。見張り続けると、実行のたびに受け手が溜まる。
    if (stream.writable) stopWatching();
  }
}
