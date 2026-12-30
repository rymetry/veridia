import type { Readable, Writable } from 'node:stream';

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
  readonly scope?: string;
  readonly [option: string]: string | boolean | undefined;
};
export type Command = (context: CliContext, options?: CommandOptions) => Promise<CommandResult>;
