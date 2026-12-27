import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { findProblems, type MutationReport } from './check-report.ts';
import { formatKillRecords, KILL_REASONS_FILE, parseKillRecords } from './kill-reasons.ts';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const reportFile = fileURLToPath(new URL('../../.mutator/report/mutation.json', import.meta.url));
const mutator = fileURLToPath(new URL('./cli.js', import.meta.resolve('@mizchi/mutator')));

// 前回の報告を、今回のものと取り違えない。
rmSync(reportFile, { force: true });
const { status } = spawnSync(
  process.execPath,
  [mutator, '--reporter', 'text', '--reporter', 'json'],
  {
    cwd: repository,
    stdio: 'inherit',
  },
);
if (status !== 0) throw new Error(`mutator が終了コード ${status} で終わりました。`);

// 終了コードだけでは足りない。子プロセスが関わる生存や、時間切れ・例外による検出は、失敗に数えられない。
const report: MutationReport = JSON.parse(readFileSync(reportFile, 'utf8'));
const recorded = existsSync(KILL_REASONS_FILE) ? readFileSync(KILL_REASONS_FILE, 'utf8') : '';
const mutants = Object.values(report.files).flatMap((file) => file.mutants);
const killed = new Set(mutants.filter(({ status }) => status === 'Killed').map(({ id }) => id));
const records = parseKillRecords(recorded).filter(({ mutant }) => killed.has(mutant));
// 使わなくなった記録を捨てる。キャッシュを使い続けても、際限なく増えないようにする。
writeFileSync(KILL_REASONS_FILE, formatKillRecords(records));

const counts = Object.entries(Object.groupBy(mutants, ({ status }) => status));
console.log(counts.map(([status, group]) => `${status} ${group?.length}`).join(', '));
const problems = findProblems(report, records);
for (const problem of problems) console.error(problem);
if (problems.length > 0) {
  console.error(`変異テストの問題: ${problems.length}件`);
  process.exitCode = 1;
}
