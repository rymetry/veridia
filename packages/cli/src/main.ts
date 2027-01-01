import type { CliContext } from './command.ts';
import { EXIT_FAILURE, reportFailure, runCli, wantsJsonOutput } from './run-cli.ts';

type Host = Pick<typeof process, 'argv' | 'cwd' | 'env' | 'stdin' | 'stdout' | 'stderr'> & {
  exitCode?: number | string | null | undefined;
};

/** 実際のプロセスと runCli をつなぐ。作業ディレクトリや端末がなくなっているときの例外も、ここで終了コードにする。 */
export async function main(host: Host): Promise<void> {
  const argv = host.argv.slice(2);
  let outputs: Pick<CliContext, 'stdout' | 'stderr'> | undefined;
  try {
    // process の入出力は、読み出したときに開かれる。
    outputs = { stdout: host.stdout, stderr: host.stderr };
    const { env, stdin } = host;
    const context = { cwd: host.cwd(), now: () => new Date(), env, stdin, ...outputs };
    host.exitCode = await runCli(argv, context);
  } catch (error) {
    const request = { json: wantsJsonOutput(argv), command: null };
    // 出力先を開けなければ、理由を伝える先がない。
    host.exitCode = outputs ? await reportFailure(error, request, outputs) : EXIT_FAILURE;
  }
}
