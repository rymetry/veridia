import type { CliContext } from './command.ts';
import { EXIT_FAILURE, reportFailure, runCli, wantsJsonOutput } from './run-cli.ts';

type Host = Pick<typeof process, 'argv' | 'cwd' | 'env' | 'stdin' | 'stdout' | 'stderr'> & {
  exitCode?: number | string | null | undefined;
};

const SQLITE_WARNING = 'SQLite is an experimental feature and might change at any time';
const warningFilters = new WeakSet<typeof process.emitWarning>();

function isSqliteWarning(warning: string | Error, type: unknown): boolean {
  // Node は Error が渡されたとき、第2引数より Error 自身の name を優先する。
  if (warning instanceof Error) {
    return warning.message === SQLITE_WARNING && warning.name === 'ExperimentalWarning';
  }
  if (warning !== SQLITE_WARNING) return false;
  return type === 'ExperimentalWarning' || (
    typeof type === 'object' && type !== null && 'type' in type && type.type === 'ExperimentalWarning'
  );
}

function suppressSqliteWarning(): void {
  const emitWarning = process.emitWarning;
  if (warningFilters.has(emitWarning)) return;
  process.emitWarning = function (this: typeof process, warning: string | Error, ...args: unknown[]) {
    if (isSqliteWarning(warning, args[0])) return;
    Reflect.apply(emitWarning, this, [warning, ...args]);
  };
  warningFilters.add(process.emitWarning);
}

/** 実際のプロセスと runCli をつなぐ。作業ディレクトリや端末がなくなっているときの例外も、ここで終了コードにする。 */
export async function main(host: Host): Promise<void> {
  const argv = host.argv.slice(2);
  let outputs: Pick<CliContext, 'stdout' | 'stderr'> | undefined;
  try {
    // process の入出力は、読み出したときに開かれる。
    outputs = { stdout: host.stdout, stderr: host.stderr };
    if (host === process) suppressSqliteWarning();
    const { env, stdin } = host;
    const context = { cwd: host.cwd(), now: () => new Date(), env, stdin, ...outputs };
    host.exitCode = await runCli(argv, context);
  } catch (error) {
    const request = { json: wantsJsonOutput(argv), command: null };
    // 出力先を開けなければ、理由を伝える先がない。
    host.exitCode = outputs ? await reportFailure(error, request, outputs) : EXIT_FAILURE;
  }
}
