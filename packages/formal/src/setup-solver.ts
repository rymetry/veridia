import { findSolver, isPinnedRelease } from './find-solver.ts';
import { platform } from './resolve-solver.ts';
import { runWithSolverSession } from './runner.ts';
import { SMOKE_QUERIES, verifySmokeAnswers } from './smt-protocol.ts';
import { installSolver } from './solver-cache.ts';
import { parseSolverConfig } from './solver-paths.ts';
import type {
  BatchRunResult,
  QueryAnswer,
  SetupSolverOptions,
  SetupSolverReport,
  SetupSolverResult,
  SolverCandidateInfo,
  SolverSetupFailed,
  SolverSource,
  SolverStageAttempt,
  VerifiedSolverInfo,
} from './types.ts';

type SmokeFailure = Exclude<BatchRunResult, { status: 'completed' }>
  | { status: 'solver_error'; phase: 'smoke'; reason: 'protocol_error'; solver: VerifiedSolverInfo; message: string }
  | { status: 'solver_unknown'; solver: VerifiedSolverInfo; message: string };

const UNUSABLE_PREFIX: Partial<Record<SolverSource, string>> = {
  path: 'PATH の',
  workspace: 'ワークスペースの',
};

function runSmoke(
  { cwd, env, tempDir }: SetupSolverOptions,
  timeoutMs: number,
  solver: SolverCandidateInfo,
): Promise<BatchRunResult> {
  return runWithSolverSession({ cwd, env, tempDir, timeoutMs, solver }, async (session) => {
    if (session.solver.source === 'path' && !isPinnedRelease(session.solver.version)) return [];
    const answers: QueryAnswer[] = [];
    for (const query of SMOKE_QUERIES) answers.push(await session.query(query));
    return answers;
  });
}

function classifySmoke(
  result: BatchRunResult,
): { status: 'ready'; solver: VerifiedSolverInfo } | SmokeFailure {
  if (result.status !== 'completed') return result;
  const status = verifySmokeAnswers(result.value);
  if (status === 'ready') return { status, solver: result.solver };
  if (status === 'solver_unknown') {
    return { status, solver: result.solver, message: 'スモーク検算で判定できないクエリがありました。' };
  }
  return {
    status: 'solver_error', phase: 'smoke', reason: 'protocol_error', solver: result.solver,
    message: 'スモーク検算の結果が期待値と異なります。',
  };
}

function unusableNote(attempts: readonly SolverStageAttempt[]): string {
  const notes: string[] = [];
  for (const attempt of attempts) {
    if (attempt.status !== 'unusable') continue;
    const prefix = UNUSABLE_PREFIX[attempt.source];
    if (prefix) notes.push(`${prefix} ${attempt.location} は使いません。${attempt.reason}`);
  }
  return notes.length ? notes.join(' ') + ' ' : '';
}

function failureDetails(result: Exclude<SmokeFailure, { status: 'solver_unknown' }>) {
  if (result.status === 'solver_timeout') {
    return { solverStatus: result.status, timeoutMs: result.timeoutMs };
  }
  if (result.reason === 'termination_unconfirmed') {
    return { solverStatus: result.status, solverErrorReason: result.reason, timeoutMs: result.timeoutMs };
  }
  return { solverStatus: result.status, solverErrorReason: result.reason };
}

function installationFailure(result: SmokeFailure): SolverSetupFailed {
  const details = result.status === 'solver_unknown'
    ? { solverStatus: result.status } : failureDetails(result);
  return {
    ok: false, code: 'SOLVER_SETUP_FAILED', externalPath: result.solver.location,
    message: result.message, ...details,
  };
}

export async function setupSolver(options: SetupSolverOptions): Promise<SetupSolverResult> {
  const config = parseSolverConfig(options.env, platform);
  if (!config.ok) return config;
  const { cacheDirectory: directory, timeoutMs } = config;
  const { cacheWrite } = options;
  function smoke(candidate: SolverCandidateInfo) {
    return runSmoke(options, timeoutMs, candidate);
  }
  const resolution = await findSolver(options.cwd, config, smoke);
  if (!resolution.ok) return resolution;
  const { solver, attempts } = resolution;
  function report(data: SetupSolverReport): SetupSolverResult {
    return { ok: true, report: data };
  }

  if (!solver) {
    if (!cacheWrite.allowInstall || !config.install) {
      return report({
        status: 'solver_not_found', solver: null, attempts, smoke: null,
        cache: { directory, action: 'skipped' },
      });
    }
    const note = unusableNote(attempts);
    if (!directory) {
      return {
        ok: false, code: 'SOLVER_SETUP_FAILED',
        message: `${note}導入先を決定できません。VERIDIA_CACHE_DIR に絶対パスを指定してください。`,
      };
    }
    await cacheWrite.beforeCacheWrite(directory);
    const installed = await installSolver(directory, async (candidate) => {
      const result = classifySmoke(await smoke(candidate));
      return result.status === 'ready' ? result.solver : installationFailure(result);
    });
    if ('ok' in installed) return { ...installed, message: note + installed.message };
    return report({
      status: 'ready', solver: installed, attempts, smoke: { passed: true },
      cache: { directory, action: 'installed' },
    });
  }

  const action = solver.stage === 'cache' ? 'reused' : 'not_needed';
  const common = { attempts, cache: { directory, action } } as const;
  const result = classifySmoke(resolution.answer !== undefined ? resolution.answer : await smoke(solver));
  if (result.status === 'ready') {
    return report({ ...common, status: 'ready', solver: result.solver, smoke: { passed: true } });
  }
  const { status, message } = result;
  if (status === 'solver_unknown') {
    return report({
      ...common, status, solver: result.solver,
      smoke: { passed: false, reason: 'unknown_result', message },
    });
  }
  if (solver.source === 'env' && result.phase === 'handshake') {
    return {
      ok: false, code: 'SOLVER_CONFIG_INVALID', variable: 'VERIDIA_Z3_PATH',
      externalPath: solver.location, message, ...failureDetails(result),
    };
  }
  if (status === 'solver_timeout') {
    return report({
      ...common, status, solver: result.solver,
      smoke: { passed: false, timeoutMs: result.timeoutMs, message },
    });
  }
  const { reason } = result;
  return report({
    ...common, status, solver: result.solver,
    smoke: reason === 'termination_unconfirmed'
      ? { passed: false, reason, message, timeoutMs: result.timeoutMs }
      : { passed: false, reason, message },
  });
}
