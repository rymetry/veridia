import { finished, type Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { openArtifactReader, openArtifactStore, OperationError, type ErrorDetails } from '@veridia/core';
import { isValidId } from '@veridia/schema';
import type { CliContext, NamedCommand, OptionDefinitions } from './command.ts';
import { checkCommand } from './check-command.ts';
import { completeOutput } from './complete-output.ts';
import { initCommand } from './init-command.ts';
import { statusCommand } from './status-command.ts';

const EXIT_USAGE = 2;
export const EXIT_FAILURE = 3;

const JSON_OPTION = { json: { type: 'boolean' } } as const;

type Streams = Pick<CliContext, 'stdout' | 'stderr'>;
type Request = { readonly json: boolean; readonly command: string | null };
type Cli = (argv: readonly string[], context: CliContext) => Promise<number>;

const COMMANDS: readonly NamedCommand[] = [
  { name: 'init', run: initCommand },
  {
    name: 'check',
    access: 'none',
    options: { scope: { type: 'string' } },
    prepare(context, { options }) {
      if (options.scope !== undefined && !isValidId(options.scope, 'feature')) {
        throw new OperationError('USAGE', '--scope には有効な FEAT-* の ID を指定してください。');
      }
      return () => checkCommand(context, options);
    },
  },
  { name: 'status', run: statusCommand },
];

/** コマンドの表から CLI を作る。できた CLI は例外を投げず、どの失敗も終了コードで返す。 */
export function createCli(commands: readonly NamedCommand[]): Cli {
  return async (argv, context) => {
    // 取り出すたびに答えが変わる context でも、始めに見張った出力先だけを使う。
    const streams = attempt(() => ({ stdout: context.stdout, stderr: context.stderr }));
    if (!streams) return EXIT_FAILURE;
    let json = false;
    let command: string | null = null;
    // 出力先は、コマンドが動いている間に壊れることもある。
    const watches: (() => void)[] = [];
    try {
      const candidate = findCommand(commands, argv);
      json = wantsJsonOutput(argv, candidate);
      for (const stream of Object.values(streams)) watches.push(watch(stream, () => {}));
      const { name, run } = await selectCommand(commands, argv, candidate.command, context);
      command = name;
      const { exitCode, data, text } = await run();
      const output = json ? JSON.stringify({ ok: exitCode === 0, command, data }) : text;
      return (await send(streams.stdout, output)) ? exitCode : EXIT_FAILURE;
    } catch (error) {
      return await reportFailure(error, { json, command }, streams);
    } finally {
      for (const stopWatching of watches) stopWatching();
    }
  };
}

export const runCli = createCli(COMMANDS);

function findCommand(commands: readonly NamedCommand[], argv: readonly string[]) {
  const allOptions: OptionDefinitions = {};
  for (const { options } of commands) Object.assign(allOptions, options);
  const { positionals } = parseCommandArgs([...argv], allOptions, false);
  const command = commands.find(({ name }) => name === positionals[0]);
  return { command, allOptions };
}

export function wantsJsonOutput(
  argv: readonly string[],
  { command, allOptions } = findCommand(COMMANDS, argv),
): boolean {
  const options = command ? command.options : allOptions;
  let expectsValue = false;
  for (const arg of argv) {
    if (arg === '--') break;
    if (!expectsValue && arg === '--json') return true;
    expectsValue = !expectsValue && arg.startsWith('--') && options?.[arg.slice(2)]?.type === 'string';
  }
  return false;
}

type Failure = { readonly code: string; readonly text: string };

/** 失敗を伝えて、終了コードを返す。伝えられなければ、使い方の誤りでも EXIT_FAILURE にする。 */
export async function reportFailure(
  error: unknown,
  request: Request,
  { stdout, stderr }: Streams,
): Promise<number> {
  // 種類を調べるだけで例外を投げるものや、文字列にできないものも投げられる。
  const { code, text } =
    attempt(() => describeFailure(error, request)) ??
    describeFailure('理由を読み取れない例外が起きました。', request);
  const sent = await send(request.json ? stdout : stderr, text);
  return sent && code === 'USAGE' ? EXIT_USAGE : EXIT_FAILURE;
}

function describeFailure(error: unknown, { json, command }: Request): Failure {
  // 作りかけの OperationError も投げられる。決まった形で伝えられるのは、項目がそろったものだけ。
  const known =
    error instanceof OperationError && error.code !== undefined && error.details !== undefined;
  const code = known ? error.code : 'INTERNAL';
  const message = String(error instanceof Error ? error.message : error);
  const details: ErrorDetails = known ? error.details : {};
  if (json) {
    return {
      code,
      text: JSON.stringify({ ok: false, command, error: { code, message, details } }),
    };
  }
  const lines = [
    `${code}: ${message}`,
    ...(details.applied ?? []).map((path) => `書き込み済み\t${path}`),
    ...(details.leftovers ?? []).map((path) => `消せずに残ったもの\t${path}`),
  ];
  return { code, text: lines.join('\n') };
}

async function selectCommand(
  commands: readonly NamedCommand[],
  argv: readonly string[],
  command: NamedCommand | undefined,
  context: CliContext,
) {
  const { positionals, values, tokens } = parseCommandArgs(
    [...argv],
    { ...command?.options, ...JSON_OPTION },
    true,
  );
  const [name, positional, extra] = positionals;
  if (
    !command ||
    name !== command.name ||
    extra !== undefined ||
    (command.positional === undefined && positional !== undefined) ||
    (command.positional === 'required' && positional === undefined)
  ) {
    const names = commands.map(({ name }) => name).join('|');
    throw new OperationError('USAGE', `使い方: veridia ${names} [--json]`);
  }
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name)) {
      throw new OperationError('USAGE', `--${token.name} は一度だけ指定できます。`);
    }
    seen.add(token.name);
  }
  for (const [key, option] of Object.entries(command.options ?? {})) {
    if (option.required && !seen.has(key)) {
      throw new OperationError('USAGE', `--${key} を指定してください。`);
    }
  }

  const { json: _json, ...options } = values;
  const args = { positional, options };
  switch (command.access) {
    case undefined:
      return { name, run: () => command.run(context, options) };
    case 'none':
      return { name, run: await command.prepare(context, args) };
    case 'read': {
      const run = await command.prepare(context, args);
      return { name, run: async () => run(await openArtifactReader(context.cwd)) };
    }
    case 'write': {
      const run = await command.prepare(context, args);
      return {
        name,
        run: async () => run(await openArtifactStore(context.cwd, command.directories)),
      };
    }
  }
}

function parseCommandArgs(args: string[], options: OptionDefinitions, strict: boolean) {
  try {
    return parseArgs({ args, options, strict, allowPositionals: true, tokens: true });
  } catch (error) {
    throw new OperationError('USAGE', error instanceof Error ? error.message : String(error));
  }
}

/** 状態を読むときや片付けるときに、例外を投げる出力先もある。 */
function attempt<T>(action: () => T): T | undefined {
  try {
    return action();
  } catch {
    // 出力先の失敗は、書けたかどうかだけで伝える。
  }
}

function canWrite(stream: Writable): boolean {
  return attempt(() => stream.writable) ?? false;
}

/** 出力先の失敗を受け取り、異常終了にしない。見張りをやめる関数を返す。 */
function watch(stream: Writable, onClose: () => void): () => void {
  // 渡されたときにもう書けない出力先の失敗は、それまでに使っていた側のもの。見張ると、実行のたびに受け手が溜まる。
  if (!canWrite(stream)) return () => {};
  const stopWatching = finished(stream, onClose);
  return () => {
    // 閉じた出力先からは、後で error イベントが届くことがある。受け手がいないとプロセスが落ちるので、見張り続ける。
    // process.stdout は閉じても書ける状態に戻る。見張り続けると、実行のたびに受け手が溜まる。
    if (canWrite(stream)) attempt(stopWatching);
  };
}

/** 書けたかどうかを返す。 */
async function send(stream: Writable, text: string): Promise<boolean> {
  // 前の失敗で止まった出力先は、書いてもコールバックを呼ばないことがある。
  if (!canWrite(stream)) return false;
  const written = Promise.withResolvers<boolean>();
  let output = stream;
  let stopWatching = () => {};
  let isWritten = false;
  try {
    output = completeOutput(stream);
    // 書いている途中で破棄された出力先も、コールバックを呼ばない。
    stopWatching = watch(output, () => written.resolve(false));
    // mutator-disable-next-line ArrowFunction: 書き終えたことを伝えない誤りは、ほとんどのテストを止め、時間切れとしてしか現れない。
    output.write(`${text}\n`, (error) => written.resolve(!error));
    isWritten = await written.promise;
  } catch {
    // その場で例外を投げる出力先もある。書けなかったものとして扱う。
  }
  // 書けなかった理由は、伝える先がないので、終了コードだけで知らせる。
  // 例外を投げた出力先は、書けるように見えたまま止まっている。閉じて、次の実行を待たせない。
  if (!isWritten) attempt(() => output.destroy());
  stopWatching();
  return isWritten;
}
