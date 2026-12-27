import { main } from './main.ts';

// mutator-disable-next-line: この行が動くのは、ビルドした CLI を別のプロセスで起動するテストだけ。
await main(process);
