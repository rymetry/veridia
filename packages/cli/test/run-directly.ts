import { runCli } from '../src/index.ts';

// ほかのプログラムが、プロセスの入出力をそのまま渡して runCli を呼ぶ場合。
const { env, stdin, stdout, stderr } = process;
const context = { cwd: process.cwd(), now: () => new Date(), env, stdin, stdout, stderr };
process.exitCode = await runCli(process.argv.slice(2), context);
