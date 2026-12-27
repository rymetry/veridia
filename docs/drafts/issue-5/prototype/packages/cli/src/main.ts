import {reportFailure, runCli} from './run-cli.ts';
type Host = Pick<typeof process, 'argv' | 'cwd' | 'env' | 'stdin' | 'stdout' | 'stderr'> & {exitCode?: number | string | null | undefined};
export async function main(host: Host): Promise<void> {
  const argv = host.argv.slice(2);
  const {env, stdin, stdout, stderr} = host;
  try {
    host.exitCode = await runCli(argv, {cwd: host.cwd(), now: () => new Date(), env, stdin, stdout, stderr});
  } catch (error) {
    host.exitCode = await reportFailure(error, {json: argv.includes('--json'), command: null}, {stdout, stderr});
  }
}
