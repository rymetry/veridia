import { finished, type Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { openArtifactReader, openArtifactStore, OperationError, type ErrorDetails } from '@veridia/core';
import { isValidId } from '@veridia/schema';
import {
  defineCommand,
  type CliContext,
  type CommandArguments,
  type NamedCommand,
  type OptionDefinitions,
} from './command.ts';
import { checkCommand } from './check-command.ts';
import { completeOutput } from './complete-output.ts';
import { initCommand } from './init-command.ts';
import { reviewCommand } from './review-command.ts';
import { setupSolverCommand } from './setup-solver-command.ts';
import { statusCommand } from './status-command.ts';

const EXIT_USAGE = 2;
export const EXIT_FAILURE = 3;

const JSON_OPTION = { json: { type: 'boolean' } } as const;

type Streams = Pick<CliContext, 'stdout' | 'stderr'>;
type Request = { readonly json: boolean; readonly command: string | null };
type Cli = (argv: readonly string[], context: CliContext) => Promise<number>;

const COMMANDS: readonly NamedCommand[] = [
  { name: 'init', run: initCommand },
  defineCommand({
    name: 'check',
    access: 'no-store',
    options: { scope: { type: 'string' } },
    prepare(context, { options }) {
      if (options.scope !== undefined && !isValidId(options.scope, 'feature')) {
        throw new OperationError('USAGE', '--scope には有効な FEAT-* の ID を指定してください。');
      }
      return () => checkCommand(context, options);
    },
  }),
  { name: 'status', run: statusCommand },
  { name: 'setup-solver', run: setupSolverCommand },
  reviewCommand,
];

/** コマンドの表から CLI を作る。できた CLI は例外を投げず、どの失敗も終了コードで返す。 */
export function createCli(commands: readonly NamedCommand[]): Cli {
  const registry = register(commands);
  return async (input, context) => {
    // 取り出すたびに答えが変わる context でも、始めに見張った出力先だけを使う。
    const streams = attempt(() => ({ stdout: context.stdout, stderr: context.stderr }));
    if (!streams) return EXIT_FAILURE;
    let json = false;
    let command: string | null = null;
    // 出力先は、コマンドが動いている間に壊れることもある。
    const watches: (() => void)[] = [];
    try {
      const argv = [...input];
      const candidate = findCommand(registry, argv);
      json = wantsJsonOutput(argv, candidate);
      for (const stream of Object.values(streams)) watches.push(watch(stream, () => {}));
      const selected = selectCommand(argv, candidate);
      command = selected.command.name;
      const { exitCode, data, text } = await execute(selected.command, selected.args, {
        ...streams,
        cwd: context.cwd,
        get now() { return context.now; },
        get env() { return context.env; },
        get stdin() { return context.stdin; },
      });
      const output = json ? JSON.stringify({ ok: exitCode === 0, command, data }) : text;
      return (await send(streams.stdout, output)) ? exitCode : EXIT_FAILURE;
    } catch (error) {
      return await reportFailure(error, { json, command }, streams);
    } finally {
      for (const stopWatching of watches) stopWatching();
    }
  };
}

export const runCli: Cli = (argv, context) => createCli(COMMANDS)(argv, context);

class DefinitionError extends TypeError {}

function optionEntries(declared: OptionDefinitions = {}) {
  // Object.entries が拾わない宣言を許すと、必須オプションの検査が抜ける。
  const prototype = Object.getPrototypeOf(declared);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new DefinitionError('オプション定義に独自のプロトタイプは指定できません。');
  }
  for (const key of Object.getOwnPropertyNames(declared)) {
    if (!Object.prototype.propertyIsEnumerable.call(declared, key)) {
      throw new DefinitionError(`--${key} は列挙可能なプロパティとして定義してください。`);
    }
  }
  return Object.entries(declared);
}

function copyOption(key: string, option: OptionDefinitions[string]) {
  if (key === 'json') throw new DefinitionError('--json は共通オプションです。');
  if (key === '__proto__') throw new DefinitionError('--__proto__ の値は取得できません。');
  for (const field of Object.getOwnPropertyNames(option)) {
    if (field !== 'type' && field !== 'required') {
      throw new DefinitionError(`--${key} では ${field} を指定できません。`);
    }
  }
  const { type, required } = option;
  if (type !== 'string' && type !== 'boolean') throw new DefinitionError(`--${key} の type が不正です。`);
  if (required !== undefined && typeof required !== 'boolean') {
    throw new DefinitionError(`--${key} の required が不正です。`);
  }
  return { type, required };
}

function register(commands: readonly NamedCommand[]) {
  const entries: NamedCommand[] = [];
  const types = new Map<string, OptionDefinitions[string]>();
  try {
    for (const command of commands) {
      if (!command) throw new DefinitionError('コマンド定義がありません。');
      const { name, access, positional } = command;
      if (entries.some((entry) => entry.name === name)) {
        throw new DefinitionError(`コマンド名 ${name} が重複しています。`);
      }
      // 予備解析と本解析で同じ型を使い、必須性はコマンドごとに保持する。
      const options = Object.fromEntries(optionEntries(command.options).map(([key, definition]) => {
        const option = copyOption(key, definition);
        const previous = types.get(key);
        if (previous && previous.type !== option.type) {
          throw new DefinitionError(`--${key} の型がコマンド間で異なります。`);
        }
        types.set(key, option);
        return [key, option] as const;
      }));
      switch (access) {
        case undefined:
          entries.push({ name, options, run: command.run.bind(command) });
          break;
        case 'no-store':
          entries.push({ name, options, positional, access, prepare: command.prepare.bind(command) });
          break;
        case 'read':
          entries.push({ name, options, positional, access, prepare: command.prepare.bind(command) });
          break;
        case 'write':
          entries.push({
            name, options, positional, access, prepare: command.prepare.bind(command),
            directories: [...command.directories],
          });
      }
    }
  } catch (error) {
    if (error instanceof DefinitionError) throw error;
    // 宣言の getter からの例外は呼び出し側の出力先に返す。
    return { error };
  }
  return { entries, allOptions: Object.fromEntries(types) };
}

function findCommand(registry: ReturnType<typeof register>, argv: readonly string[]) {
  if ('error' in registry) throw registry.error;
  const { entries, allOptions } = registry;
  const { positionals } = parseCommandArgs(argv, allOptions, false);
  const command = entries.find(({ name }) => name === positionals[0]);
  return { command, allOptions, entries };
}

export function wantsJsonOutput(
  argv: readonly string[],
  { command, allOptions } = findCommand(register(COMMANDS), argv),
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
      text: JSON.stringify({
        ok: false, command: code === 'USAGE' ? null : command, error: { code, message, details },
      }),
    };
  }
  const lines = [
    `${code}: ${message}`,
    ...(details.applied ?? []).map((path) => `書き込み済み\t${path}`),
    ...(details.leftovers ?? []).map((path) => `消せずに残ったもの\t${path}`),
  ];
  return { code, text: lines.join('\n') };
}

function selectCommand(
  argv: readonly string[],
  { command, entries }: ReturnType<typeof findCommand>,
) {
  const { positionals, values, tokens } = parseCommandArgs(
    argv,
    { ...command?.options, ...JSON_OPTION },
    true,
  );
  const [, positional, extra] = positionals;
  if (
    !command ||
    extra !== undefined ||
    (command.positional === undefined && positional !== undefined) ||
    (command.positional === 'required' && positional === undefined)
  ) {
    const names = entries.map(({ name }) => name).join('|');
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

  // 省略した --constructor などが継承メソッドにならないよう、parseArgs の null プロトタイプを保つ。
  delete values.json;
  return { command, args: { positional, options: values } };
}

async function execute(command: NamedCommand, args: CommandArguments, context: CliContext) {
  switch (command.access) {
    case undefined:
      return command.run(context, args.options);
    case 'no-store': {
      const run = await command.prepare(context, args);
      return run();
    }
    case 'read': {
      const { cwd } = context;
      const run = await command.prepare(context, args);
      return run(await openArtifactReader(cwd));
    }
    case 'write': {
      const { cwd } = context;
      const run = await command.prepare(context, args);
      return run(await openArtifactStore(cwd, command.directories));
    }
  }
}

function parseCommandArgs(args: readonly string[], options: OptionDefinitions, strict: boolean) {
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
