import type {Readable, Writable} from 'node:stream';
export interface CliContext {
  readonly cwd: string;
  readonly now: () => Date;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdin: Readable;
  readonly stdout: Writable;
  readonly stderr: Writable;
}
export type CommandResult = {readonly exitCode: 0 | 1; readonly data: object; readonly text: string};
export type Command = (context: CliContext) => Promise<CommandResult>;
