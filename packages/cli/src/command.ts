import type { Readable, Writable } from 'node:stream';
import type { ParseArgsOptionsType } from 'node:util';
import type { ArtifactDirectory, ArtifactReader, ArtifactStore } from '@veridia/core';

/** コマンドが外の世界から受け取るもの。これ以外の時計・環境変数・入出力には触れない。 */
export interface CliContext {
  readonly cwd: string;
  readonly now: () => Date;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdin: Readable;
  readonly stdout: Writable;
  readonly stderr: Writable;
}

/** exitCode の 1 は、実行はできたが判定が否だったこと。実行できなかったときは例外を投げる。 */
export type CommandResult = {
  readonly exitCode: 0 | 1;
  readonly data: object;
  readonly text: string;
};
export type CommandOptions = {
  readonly [option: string]: string | boolean | undefined;
};
export type Command = (context: CliContext, options?: CommandOptions) => Promise<CommandResult>;

export type OptionDefinitions = Readonly<Record<string, {
  readonly type: ParseArgsOptionsType;
  readonly required?: boolean;
}>>;

type Arity = 'required' | 'optional' | undefined;
type Value<T> = T extends 'boolean' ? boolean : string;
export type CommandArguments<O extends OptionDefinitions = OptionDefinitions, P extends Arity = Arity> = {
  readonly positional: P extends 'required' ? string : P extends 'optional' ? string | undefined : undefined;
  readonly options: {
    readonly [K in keyof O]: Value<O[K]['type']> | (O[K]['required'] extends true ? never : undefined);
  };
};

type Handler<T> = T extends void ? () => Promise<CommandResult> : (artifacts: T) => Promise<CommandResult>;
export type Prepare<T, O extends OptionDefinitions = OptionDefinitions, P extends Arity = Arity> = (
  context: CliContext,
  args: CommandArguments<O, P>,
) => Handler<T> | Promise<Handler<T>>;

type Preparation<O extends OptionDefinitions, P extends Arity> =
  | { readonly access: 'no-store'; readonly prepare: Prepare<void, O, P> }
  | { readonly access: 'read'; readonly prepare: Prepare<ArtifactReader, O, P> }
  | {
      readonly access: 'write';
      readonly directories: readonly [ArtifactDirectory, ...ArtifactDirectory[]];
      readonly prepare: Prepare<ArtifactStore, O, P>;
    };

type PreparedCommand<O extends OptionDefinitions, P extends Arity> = {
  readonly name: string;
} & ({} extends O ? { readonly options?: O } : { readonly options: O })
  & ([P] extends ['required'] ? { readonly positional: P } : { readonly positional?: P })
  & Preparation<NoInfer<O>, NoInfer<P>>;

export type NamedCommand = PreparedCommand<OptionDefinitions, Arity> | {
  readonly name: string;
  readonly options?: OptionDefinitions;
  readonly positional?: never;
  readonly access?: never;
  readonly run: Command;
};

/** 個々の宣言から引数型を推論し、検査後にだけ prepare を呼ぶ共通の表に載せる。 */
export function defineCommand<const O extends OptionDefinitions = {}, P extends Arity = undefined>(
  command: PreparedCommand<O, P>,
): NamedCommand;
export function defineCommand(command: NamedCommand): NamedCommand {
  return command;
}
