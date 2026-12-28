import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  findAccidentalKills,
  findProblems,
  mutantsOf,
  replaceMutants,
  type MutationReport,
} from './check-report.ts';
import {
  formatKillRecords,
  KILL_REASONS_FILE,
  parseKillRecords,
  type KillRecord,
} from './kill-reasons.ts';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const mutator = fileURLToPath(new URL('./cli.js', import.meta.resolve('@mizchi/mutator')));

function runMutator(directory: string, options: readonly string[]): MutationReport {
  const reportFile = join(repository, directory, 'mutation.json');
  // 前回の報告を、今回のものと取り違えない。
  rmSync(reportFile, { force: true });
  const reporters = ['--reporter', 'text', '--reporter', 'json', '--report-dir', directory];
  const { status } = spawnSync(process.execPath, [mutator, ...reporters, ...options], {
    cwd: repository,
    stdio: 'inherit',
  });
  if (status !== 0) throw new Error(`mutator が終了コード ${status} で終わりました。`);
  return JSON.parse(readFileSync(reportFile, 'utf8'));
}

function readRecords(): readonly KillRecord[] {
  return parseKillRecords(
    existsSync(KILL_REASONS_FILE) ? readFileSync(KILL_REASONS_FILE, 'utf8') : '',
  );
}

let report = runMutator('.mutator/report', []);
// 最初に落ちたテストが例外で止まっただけでも、ほかのテストは期待と比べて検出するかもしれない。残りのテストも動かして確かめる。
const accidental = findAccidentalKills(report, readRecords());
if (accidental.length > 0) {
  // --only だけで動かすと、全体のキャッシュが失われる。--include を付けると、別のキャッシュが使われる。
  const files = [...new Set(accidental.map(({ file }) => file))];
  const complete = runMutator('.mutator/report-every-test', [
    '--kill-matrix',
    ...files.flatMap((file) => ['--include', file]),
    ...accidental.flatMap(({ id }) => ['--only', id]),
  ]);
  report = replaceMutants(report, complete, accidental);
}

// 終了コードだけでは足りない。子プロセスが関わる生存や、時間切れ・例外による検出は、失敗に数えられない。
const mutants = mutantsOf(report);
const killed = new Set(mutants.filter(({ status }) => status === 'Killed').map(({ id }) => id));
const records = readRecords().filter(({ mutant }) => killed.has(mutant));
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
