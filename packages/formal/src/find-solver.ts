import { resolveSolver, type SolverConfig } from './resolve-solver.ts';
import { releaseOf } from './smt-protocol.ts';
import { PINNED_Z3_SOLVER_VERSION } from './solver-archives.ts';
import type { SolverCandidateInfo } from './types.ts';

interface RunResult {
  readonly solver: SolverCandidateInfo;
  /** 異常の内容。正常なら省く。 */
  readonly message?: string;
}

type FoundSolver<T> = Awaited<ReturnType<typeof resolveSolver>> & {
  /** `PATH` の Z3 を選んだときの、`run` の結果。 */
  readonly answer?: T;
};

/**
 * 使うソルバを1つに決める。`PATH` の Z3 だけは `run` で起動し、固定版と違う版を答えたら次の候補へ進む。
 * 版を答える前の異常は、次の候補で隠さずに `answer` で伝える。
 */
export async function findSolver<T extends RunResult>(
  cwd: string,
  config: SolverConfig,
  run: (solver: SolverCandidateInfo) => Promise<T>,
): Promise<FoundSolver<T>> {
  const found = await resolveSolver(cwd, config);
  if (!found.ok || found.solver?.source !== 'path') return found;
  const answer = await run(found.solver);
  const { stage, source, location, version } = answer.solver;
  const release = version === null ? null : releaseOf(version) ?? JSON.stringify(version);
  if (release === null || release === PINNED_Z3_SOLVER_VERSION) return { ...found, answer };

  const next = await resolveSolver(cwd, { ...config, directories: [] });
  if (!next.ok) return next;
  const reason = `固定版 ${PINNED_Z3_SOLVER_VERSION} と異なる版の Z3 です（${release}）。` +
    (answer.message ?? '');
  return {
    ...next,
    attempts: [
      { stage, source, status: 'unusable', location, reason },
      ...next.attempts.filter((attempt) => attempt.stage !== 'native'),
    ],
  };
}
