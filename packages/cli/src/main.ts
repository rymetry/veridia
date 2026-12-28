import { completeOutput } from './complete-output.ts';
import { reportFailure, runCli } from './run-cli.ts';

type Host = Pick<typeof process, 'argv' | 'cwd' | 'env' | 'stdin' | 'stdout' | 'stderr'> & {
  exitCode?: number | string | null | undefined;
};

/** 実際のプロセスと runCli をつなぐ。作業ディレクトリが消えているときの例外も、ここで終了コードにする。 */
export async function main(host: Host): Promise<void> {
  const argv = host.argv.slice(2);
  const { env, stdin } = host;
  const [stdout, stderr] = [completeOutput(host.stdout), completeOutput(host.stderr)];
  try {
    const context = { cwd: host.cwd(), now: () => new Date(), env, stdin, stdout, stderr };
    host.exitCode = await runCli(argv, context);
  } catch (error) {
    host.exitCode = await reportFailure(
      error,
      { json: argv.includes('--json'), command: null },
      { stdout, stderr },
    );
  }
}
