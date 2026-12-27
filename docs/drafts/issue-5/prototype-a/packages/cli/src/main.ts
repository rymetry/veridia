import {runCli} from './run-cli.ts';
export type Host = Pick<NodeJS.Process, 'argv' | 'cwd' | 'env' | 'stdin' | 'stdout' | 'stderr'> & {exitCode?: number | string | null | undefined};
export async function main(host: Host): Promise<void> {
  host.exitCode = await runCli(host.argv.slice(2), {
    cwd: host.cwd(), now: () => new Date(), env: host.env, stdin: host.stdin, stdout: host.stdout, stderr: host.stderr,
  });
}
