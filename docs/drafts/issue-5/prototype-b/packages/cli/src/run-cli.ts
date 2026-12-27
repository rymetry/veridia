import {parseArgs} from 'node:util';
import type {Writable} from 'node:stream';
import {OperationError} from '@veridia/core';
import type {CliContext, Command} from './command.ts';
import {initCommand} from './init-command.ts';

const commands: ReadonlyMap<string, Command> = new Map([['init', initCommand]]);
const EXIT_USAGE = 2;
const EXIT_FAILURE = 3;

export async function runCli(argv: readonly string[], context: CliContext): Promise<number> {
  const json = argv.includes('--json');
  let name: string | null = null;
  try {
    const parsed = parse(argv);
    name = parsed.name;
    const result = await parsed.command(context);
    await write(context.stdout, json ? JSON.stringify({ok: result.exitCode === 0, command: name, data: result.data}) : result.text);
    return result.exitCode;
  } catch (error) {
    const failure = error instanceof OperationError
      ? {code: error.code, message: error.message, details: error.details}
      : {code: 'INTERNAL', message: error instanceof Error ? error.message : String(error), details: {}};
    if (json) await write(context.stdout, JSON.stringify({ok: false, command: name, error: failure}));
    else await write(context.stderr, `${failure.code}: ${failure.message}`);
    return failure.code === 'USAGE' ? EXIT_USAGE : EXIT_FAILURE;
  }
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
  if (name === undefined || command === undefined || rest.length > 0) throw new OperationError('USAGE', `使い方: init [--json]`);
  return {name, command};
}

function write(stream: Writable, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.once('error', reject);
    stream.write(`${text}\n`, (error) => {
      stream.off('error', reject);
      if (error) reject(error); else resolve();
    });
  });
}
