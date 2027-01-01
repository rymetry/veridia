import {
  compareTimestamps, isIsoTimestampWithTimezone, isNonBlankString, isSha256Hex, isValidDecisionIdForGate,
  normalizeId, type DecisionBaseline, type WatchBaseline,
} from '@veridia/schema';
import { decisionRounds } from './decision-rounds.ts';
import { canonicalJson, filePaths, sha256, type SourceFile } from './gate-inputs.ts';
import type { GateIssue } from './gate-issue.ts';
import { outsideCodeScope } from './layout.ts';
import { glob } from './watch-glob.ts';
import { isPlainRecord } from './workspace-facts.ts';

export type WatchEnvironment =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'unborn' | 'non_git' }
  | {
      readonly kind: 'git';
      /** 初回に旧定義を読み取った出所。照合するのはそこで得たパターン。 */
      readonly source: 'HEAD' | 'base';
      readonly previousPaths: readonly string[] | 'new' | 'unknown';
    };

export type WatchScope = Pick<WatchBaseline, 'previousPaths' | 'reconfirmedDecisionIds'>;

export type WatchSnapshot = {
  readonly environment: WatchEnvironment;
  /** 正規化済みのワークスペース相対 POSIX パス。workspacePrefix 指定時はリポジトリ相対。Git の内容は保存形式。 */
  readonly files: readonly SourceFile[] | 'unavailable';
  /** リポジトリ相対の一覧を渡す場合の、ワークスペースまでの接頭辞（例 pkg/）。 */
  readonly workspacePrefix?: string;
  /** 復元できない範囲を明示的に再確認する新規決裁だけで指定する。 */
  readonly recovery?: Required<WatchScope>;
};

export type WatchReview =
  | { readonly ok: false; readonly reason: 'environment_unknown' | 'paths_unknown' | 'code_unavailable' }
  | {
      readonly ok: true;
      readonly baseline: WatchBaseline;
      readonly matches: readonly string[];
    };

export type Approval = {
  readonly id?: string;
  readonly decidedAt?: string;
  readonly baseline?: DecisionBaseline;
};

export interface MonitoringResult {
  readonly comparison: 'match' | 'drift' | 'method_changed' | 'unknown';
  readonly definition: 'unchanged' | 'reconfirmation_required' | 'unknown';
}

function isDesignId(id: string) {
  return typeof id === 'string' && (isValidDecisionIdForGate(id, 'gate2') || isValidDecisionIdForGate(id, 'gate1+2'));
}

// getter と疎配列を含む外部の値を一度だけ読み、検査した列を照合と返却にも使う。
function readList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return;
  const entries: unknown[] = Array.from(value);
  if (entries.every((entry): entry is string => typeof entry === 'string' && isNonBlankString(entry))) return entries;
}

function validRecovery(paths: readonly string[], ids: readonly string[]): boolean {
  return paths.length > 0 && Array.isArray(ids) && ids.length > 0 && Array.from(ids).every(isDesignId) &&
    new Set(ids.map(normalizeId)).size === ids.length;
}

export function isWatchBaseline(value: DecisionBaseline | undefined): value is WatchBaseline {
  if (!value || Object.hasOwn(value, 'commit')) return false;
  const { previousPaths, currentPaths, method, digest, reconfirmedDecisionIds } = value;
  const previous = readList(previousPaths);
  if (!previous || !readList(currentPaths)?.length) return false;
  return (method === 'raw' || method === 'git') && typeof digest === 'string' && isSha256Hex(digest) &&
    (reconfirmedDecisionIds === undefined || validRecovery(previous, reconfirmedDecisionIds));
}

export function snapshotBaseline(value: DecisionBaseline): DecisionBaseline {
  const baseline = { ...value };
  for (const key of ['previousPaths', 'currentPaths', 'reconfirmedDecisionIds'] as const) {
    const paths = baseline[key];
    if (Array.isArray(paths)) baseline[key] = paths.slice();
  }
  return baseline;
}

export function isLegacyBaseline(value: DecisionBaseline): boolean {
  const [key, extra] = Object.keys(value);
  if (extra !== undefined || (key !== 'commit' && key !== 'digest')) return false;
  const identity = value[key];
  return typeof identity === 'string' && isNonBlankString(identity);
}

export type WatchHistory = {
  readonly confirmed: boolean;
  readonly paths: readonly string[];
  readonly unknown: readonly string[];
} | 'unrecoverable';

export function emptyWatchHistory(): WatchHistory {
  return { confirmed: false, paths: [], unknown: [] };
}

function continuous(history: WatchHistory, { previousPaths, reconfirmedDecisionIds }: WatchScope): boolean {
  if (history === 'unrecoverable') return false;
  const { paths, unknown } = history;
  if (!unknown.length) {
    if (reconfirmedDecisionIds) return false;
    return history.confirmed ? canonicalJson(paths) === canonicalJson(previousPaths)
      : paths.every((path) => previousPaths.includes(path));
  }
  return reconfirmedDecisionIds !== undefined &&
    canonicalJson([...reconfirmedDecisionIds].sort()) === canonicalJson(unknown) &&
    paths.every((path) => previousPaths.includes(path));
}

export function canConfirmWatch(history: WatchHistory, baseline: DecisionBaseline | undefined): baseline is WatchBaseline {
  return isWatchBaseline(baseline) && baseline.previousPaths.every(glob) && baseline.currentPaths.every(glob) &&
    continuous(history, baseline);
}

export function advanceWatch(
  history: WatchHistory,
  approvals: readonly Approval[],
  blocked: boolean,
): WatchHistory {
  if (history === 'unrecoverable' || !approvals.length) return history;
  const paths = new Set(history.paths);
  const unknown = new Set(history.unknown);
  for (const { id, baseline } of approvals) {
    // 方式や識別値を復元できなくても、読める旧・新の範囲は再確認の対象に残す。
    const valid = canConfirmWatch(history, baseline);
    if (valid && !blocked) return { confirmed: true, paths: baseline.currentPaths, unknown: [] };
    const all = [baseline?.previousPaths, baseline?.currentPaths].filter(Array.isArray).flat();
    for (const path of all.filter(glob)) paths.add(path);
    if (valid) continue;
    if (!id) return 'unrecoverable';
    unknown.add(id);
  }
  return { confirmed: history.confirmed, paths: [...paths].sort(), unknown: [...unknown].sort() };
}

export function previousScope({ recovery, environment }: WatchSnapshot, history: WatchHistory): WatchScope | undefined {
  if (history === 'unrecoverable') return;
  let paths = history.paths;
  if (!history.confirmed && environment.kind === 'git') {
    const fromGit = environment.previousPaths;
    if (fromGit !== 'new') {
      const previous = readList(fromGit);
      if (!previous?.length) return;
      paths = [...new Set([...paths, ...previous])];
    }
  }
  if (recovery !== undefined) {
    if (!recovery) return;
    const previousPaths = readList(recovery.previousPaths);
    const reconfirmedDecisionIds = readList(recovery.reconfirmedDecisionIds);
    if (!previousPaths || !reconfirmedDecisionIds || !validRecovery(previousPaths, reconfirmedDecisionIds) ||
        !continuous({ ...history, paths }, { previousPaths, reconfirmedDecisionIds })) return;
    return { previousPaths, reconfirmedDecisionIds: history.unknown };
  }
  if (history.unknown.length) return;
  return { previousPaths: paths };
}

function readEnvironment(environment: WatchEnvironment): WatchEnvironment {
  if (!environment) return { kind: 'unknown' };
  const { kind } = environment;
  if (kind === 'non_git' || kind === 'unborn') return { kind };
  if (kind === 'git') {
    const { source, previousPaths } = environment;
    if (source === 'HEAD' || source === 'base') return { kind, source, previousPaths };
  }
  return { kind: 'unknown' };
}

function readWatch({ environment, files, workspacePrefix, recovery }: WatchSnapshot): WatchSnapshot {
  return { environment: readEnvironment(environment), files, workspacePrefix, recovery };
}

export function reviewWatch(
  input: WatchSnapshot,
  currentPaths: readonly string[],
  history: WatchHistory,
  pathOf: (file: SourceFile) => string,
): WatchReview {
  const snapshot = readWatch(input);
  return measure(snapshot, currentPaths, previousScope(snapshot, history), pathOf);
}

type DatedApproval = Approval & { readonly decidedAt: string };

function snapshotApproval({ id, decidedAt, baseline }: Approval): Approval {
  return { id, decidedAt, baseline: baseline && snapshotBaseline(baseline) };
}

/**
 * Gate 2・一括承認を時刻順で評価する。時刻の省略は全件同刻の場合だけ許す。
 * recorded の再照合は、承認時に保存した旧・新両方のパターンで行う。
 * 決裁は parseDecision 等で検証済みのプレーンオブジェクトを使い、共有配列を含め判定中は変更しない。
 */
export function reviewWatchPaths(
  input: WatchSnapshot,
  currentPaths: readonly string[],
  approvals: readonly Approval[] = [],
  recorded?: Approval,
): WatchReview {
  const snapshot = readWatch(input);
  if (snapshot.environment.kind === 'unknown') return { ok: false, reason: 'environment_unknown' };
  if (!Array.isArray(approvals) || (recorded !== undefined && !isPlainRecord(recorded))) {
    return { ok: false, reason: 'paths_unknown' };
  }
  const previous: Approval[] = [];
  for (const item of approvals) {
    if (!isPlainRecord(item)) return { ok: false, reason: 'paths_unknown' };
    previous.push(snapshotApproval(item));
  }
  const saved = recorded && snapshotApproval(recorded);
  const savedAt = saved?.decidedAt;
  if (savedAt !== undefined && !isIsoTimestampWithTimezone(savedAt)) return { ok: false, reason: 'paths_unknown' };
  const ids = new Set<string>();
  for (const { id } of saved ? [...previous, saved] : previous) {
    if (id === undefined) continue;
    if (!isDesignId(id)) return { ok: false, reason: 'paths_unknown' };
    const key = normalizeId(id);
    if (ids.has(key)) return { ok: false, reason: 'paths_unknown' };
    ids.add(key);
  }
  let history = emptyWatchHistory();
  if (previous.every((item) => item.decidedAt === undefined)) {
    history = advanceWatch(history, previous, previous.length > 1);
  } else {
    if (!previous.every((item): item is DatedApproval =>
      item.decidedAt !== undefined && isIsoTimestampWithTimezone(item.decidedAt) &&
      (savedAt === undefined || compareTimestamps(item.decidedAt, savedAt) < 0)
    )) return { ok: false, reason: 'paths_unknown' };
    for (const round of decisionRounds(previous)) history = advanceWatch(history, round, round.length > 1);
  }
  if (!saved) return measure(snapshot, currentPaths, previousScope(snapshot, history));
  const { baseline } = saved;
  if (!isWatchBaseline(baseline) || !continuous(history, baseline)) {
    return { ok: false, reason: 'paths_unknown' };
  }
  return measure(snapshot, baseline.currentPaths, baseline);
}

export function checkMonitoring(
  input: WatchSnapshot,
  patterns: readonly string[],
  history: WatchHistory,
  { baseline }: Approval,
  candidate: boolean,
  pathOf: (file: SourceFile) => string,
): { monitoring: MonitoringResult; issues: readonly GateIssue[] } {
  const snapshot = readWatch(input);
  if (snapshot.environment.kind === 'unknown' || !isWatchBaseline(baseline)) {
    return {
      monitoring: { comparison: 'unknown', definition: 'unknown' },
      issues: [{ code: snapshot.environment.kind === 'unknown' ? 'environment_unknown' : 'paths_unknown' }],
    };
  }

  const review = measure(snapshot, baseline.currentPaths, baseline, pathOf);
  const comparison = !review.ok ? 'unknown' : review.baseline.method !== baseline.method ? 'method_changed'
    : review.baseline.digest === baseline.digest ? 'match' : 'drift';
  const scope = candidate ? previousScope(snapshot, history) : baseline;
  const currentPaths = readList(patterns);
  const definition = !scope || (candidate && !scope.previousPaths.every(glob)) ||
    !currentPaths?.length || !currentPaths.every(glob) ? 'unknown'
    : continuous(history, baseline) && baseline.previousPaths.every(glob) &&
      canonicalJson([currentPaths, scope.previousPaths]) === canonicalJson([baseline.currentPaths, baseline.previousPaths])
      ? 'unchanged' : 'reconfirmation_required';
  const monitoring: MonitoringResult = { comparison, definition };
  if (!review.ok) return { monitoring, issues: [{ code: review.reason }] };
  if (definition === 'unknown') return { monitoring, issues: [{ code: 'paths_unknown' }] };
  return { monitoring, issues: comparison === 'match' && definition === 'unchanged' ? [] : [{ code: 'baseline_changed' }] };
}

function measure(
  snapshot: WatchSnapshot,
  requested: readonly string[],
  previous: WatchScope | undefined,
  pathOf = filePaths(),
): WatchReview {
  const { environment, files, workspacePrefix = '' } = snapshot;
  if (environment.kind === 'unknown') return { ok: false, reason: 'environment_unknown' };
  const currentPaths = readList(requested);
  if (!previous || !currentPaths?.length) return { ok: false, reason: 'paths_unknown' };
  if (!Array.isArray(files)) return { ok: false, reason: 'code_unavailable' };
  const { previousPaths, reconfirmedDecisionIds } = previous;
  const scope = reconfirmedDecisionIds ? { previousPaths, reconfirmedDecisionIds } : { previousPaths };
  const method = environment.kind === 'non_git' ? 'raw' : 'git';
  const patterns = [...scope.previousPaths, ...currentPaths].map(glob);
  if (!patterns.every((match) => match !== undefined) || typeof workspacePrefix !== 'string' ||
      !/^(?:(?!\.{1,2}\/)[^/\0]+\/)*$/.test(workspacePrefix)) {
    return { ok: false, reason: 'paths_unknown' };
  }
  const hashes: Record<string, string> = Object.create(null);
  const seen = new Set<string>();
  for (const file of files) {
    if (!file) return { ok: false, reason: 'code_unavailable' };
    const name = pathOf(file);
    if (typeof name !== 'string' || seen.has(name) || name.includes('\0') ||
        name.split('/').some((part) => !part || part === '.' || part === '..')) {
      return { ok: false, reason: 'code_unavailable' };
    }
    seen.add(name);
    if (!name.startsWith(workspacePrefix)) continue;
    const path = name.slice(workspacePrefix.length);
    if (outsideCodeScope(path)) continue;
    if (patterns.some((match) => match(path))) {
      const { bytes }: SourceFile = file;
      if (!ArrayBuffer.isView(bytes) || Object.prototype.toString.call(bytes) !== '[object Uint8Array]') {
        return { ok: false, reason: 'code_unavailable' };
      }
      hashes[path] = sha256(bytes);
    }
  }
  const digest = sha256(canonicalJson({ method, ...scope, currentPaths, hashes }));
  return {
    ok: true,
    baseline: { method, ...scope, currentPaths, digest },
    matches: Object.keys(hashes).sort(),
  };
}
