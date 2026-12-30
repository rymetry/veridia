import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  findProblems,
  findUndecided,
  mutantsOf,
  replaceMutants,
  selectDiff,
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

function comparisonCommit(args: readonly string[]): string | undefined {
  if (args.length === 0) return undefined;
  const [mode, ref = 'origin/main'] = args;
  if (mode !== '--diff' || args.length > 2 || !ref || ref.trim() !== ref || ref.startsWith('-')) {
    throw new Error('使い方: pnpm mutation または pnpm mutation:diff [ref]');
  }
  // mutator と同じく、呼び出し元の Git hook が指す別のリポジトリを参照しない。
  const localEnvNames = execFileSync('git', ['rev-parse', '--local-env-vars'], {
    cwd: repository,
    encoding: 'utf8',
  });
  const env = { ...process.env };
  for (const name of localEnvNames.trim().split(/\r?\n/)) delete env[name];

  function resolve(revision: string): string {
    const { error, status, stdout } = spawnSync(
      'git',
      ['rev-parse', '--verify', '--end-of-options', revision],
      { cwd: repository, env, encoding: 'utf8' },
    );
    if (error) throw error;
    // ^HEAD などの除外指定は成功しても、出力に ^ が付く。
    const id = stdout.trim();
    if (status !== 0 || !/^[0-9a-f]+$/.test(id)) {
      throw new Error(`比較先「${ref}」を単一のコミットに解決できません。`);
    }
    return id;
  }
  // <ref>:<path> の末尾に ^{commit} を付けるとファイル名の一部になる。
  return resolve(`${resolve(ref)}^{commit}`);
}

function runMutator(directory: string, options: readonly string[], since?: string): MutationReport {
  const reportFile = join(repository, directory, 'mutation.json');
  // 前回の報告を、今回のものと取り違えない。
  rmSync(reportFile, { force: true });
  const reporters = ['--reporter', 'json', '--report-dir', directory];
  const selection = since ? ['--reporter', 'agent', '--since', since] : ['--reporter', 'text'];
  const { status, error, stdout } = spawnSync(
    process.execPath,
    [mutator, ...reporters, ...selection, ...options],
    {
      cwd: repository,
      stdio: ['inherit', since ? 'pipe' : 'inherit', 'inherit'],
      encoding: 'utf8',
      // agent は生き残った変異ごとに周辺のソースコードも出力する。
      maxBuffer: 128 * 1024 * 1024,
    },
  );
  if (error) throw error;
  if (status !== 0) throw new Error(`mutator が終了コード ${status} で終わりました。`);
  const report: MutationReport = JSON.parse(readFileSync(reportFile, 'utf8'));
  if (!since) return report;
  const { scope, counts, warnings } = JSON.parse(stdout);
  if (scope !== 'diff') throw new Error('mutator の報告が差分ではありません。');
  const childProcessFiles = new Set<string>();
  for (const warning of warnings) {
    if (warning.kind === 'childProcessTest') childProcessFiles.add(warning.test.split('#')[0]);
    else console.warn(warning.message);
  }
  if (childProcessFiles.size > 0) {
    console.warn(`子プロセス内の変異は観測できません: ${[...childProcessFiles].join(', ')}`);
  }
  return selectDiff(report, counts);
}

function readRecords(): readonly KillRecord[] {
  return parseKillRecords(
    existsSync(KILL_REASONS_FILE) ? readFileSync(KILL_REASONS_FILE, 'utf8') : '',
  );
}

const since = comparisonCommit(process.argv.slice(2));
let report = runMutator('.mutator/report', [], since);
if (since) {
  const targets = mutantsOf(report);
  const rechecked = targets.filter((mutant) => mutant.rechecked).length;
  console.log(`差分 ${targets.length - rechecked}件、差分外の再検査 ${rechecked}件`);
}
// 最初に落ちたテストが例外で止まっただけなら、残りのテストも動かして、期待と比べて検出するかを確かめる。
let records = readRecords();
const undecided = findUndecided(report, records);
if (undecided.length > 0) {
  // --include だけだと snapshot.json が上書きされるので、再検査のキャッシュを分ける。
  const files = [...new Set(undecided.map(({ file }) => file))];
  const complete = runMutator('.mutator/report-every-test', [
    '--kill-matrix',
    '--shard',
    '1/1',
    ...files.flatMap((file) => ['--include', file]),
    ...undecided.flatMap(({ id }) => ['--only', id]),
  ]);
  report = replaceMutants(report, complete, undecided);
  records = readRecords();
}

// 終了コードだけでは足りない。子プロセスが関わる生存や、時間切れ・例外による検出は、失敗に数えられない。
const mutants = mutantsOf(report);
// 差分からは対象外の記録がまだ必要か分からない。全体を調べた後だけ整理する。
if (!since) {
  const killed = new Set(mutants.filter(({ status }) => status === 'Killed').map(({ id }) => id));
  writeFileSync(
    KILL_REASONS_FILE,
    formatKillRecords(records.filter(({ mutant }) => killed.has(mutant))),
  );
}

const emptyDiff = since !== undefined && mutants.length === 0;
const counts = Object.entries(Object.groupBy(mutants, ({ status }) => status));
if (emptyDiff) console.log('判定対象は0件です。');
else console.log(counts.map(([status, group]) => `${status} ${group?.length}`).join(', '));
const problems = emptyDiff ? [] : findProblems(report, records);
for (const problem of problems) console.error(problem);
if (problems.length > 0) {
  console.error(`変異テストの問題: ${problems.length}件`);
  process.exitCode = 1;
}
