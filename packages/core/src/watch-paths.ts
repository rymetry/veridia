import {
  compareTimestamps, isNonBlankString, type DecisionBaseline, type WatchBaseline,
} from '@veridia/schema';
import { canonicalJson, sha256, type SourceFile } from './gate-inputs.ts';

export type WatchEnvironment =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'unborn' | 'non_git' }
  | {
      readonly kind: 'git';
      /** 初回に旧定義を読み取った出所。照合するのはそこで得たパターン。 */
      readonly source: 'HEAD' | 'base';
      readonly previousPaths: readonly string[] | 'new' | 'unknown';
    };

type Scope = Pick<WatchBaseline, 'previousPaths' | 'reconfirmedDecisionIds'>;

export type WatchSnapshot = {
  readonly environment: WatchEnvironment;
  /** 正規化済みのワークスペース相対 POSIX パス。Git では保存形式へ変換済みの内容。 */
  readonly files: readonly SourceFile[] | 'unavailable';
  /** リポジトリ相対の一覧を渡す場合の、ワークスペースまでの接頭辞（例 pkg/）。 */
  readonly workspacePrefix?: string;
  /** 旧形式で失われた範囲を明示的に再確認する新規決裁だけで指定する。 */
  readonly recovery?: Required<Scope>;
};

export type WatchReview =
  | { readonly ok: false; readonly reason: 'environment_unknown' | 'paths_unknown' | 'code_unavailable' }
  | {
      readonly ok: true;
      readonly baseline: WatchBaseline;
      readonly matches: readonly string[];
    };

type Approval = {
  readonly id?: string;
  readonly decidedAt?: string;
  readonly baseline?: DecisionBaseline;
};

function approvalsByTime(previous: readonly Approval[]) {
  const rounds: Approval[][] = [];
  for (const approval of previous) {
    const last = rounds.at(-1);
    const at = last?.[0]?.decidedAt;
    if (last && (!at || !approval.decidedAt || compareTimestamps(at, approval.decidedAt) === 0)) {
      last.push(approval);
    } else {
      rounds.push([approval]);
    }
  }
  return rounds.reverse();
}

function previousScope(
  previous: readonly Approval[],
  saved: Approval | undefined,
  { environment, recovery }: WatchSnapshot,
): Scope | undefined {
  let paths: readonly string[] | undefined;
  const unknown: string[] = [];

  function confirmed(scope: Scope): boolean {
    return scope.reconfirmedDecisionIds !== undefined &&
      canonicalJson([...scope.reconfirmedDecisionIds].sort()) === canonicalJson([...unknown].sort()) &&
      scope.previousPaths.length > 0 && scope.previousPaths.every(isNonBlankString) &&
      (!paths || paths.every((path) => scope.previousPaths.includes(path)));
  }

  // 不整合な縮小を次の比較元にせず、同刻の承認はすべて同じ直前の範囲から判定する。
  for (const round of approvalsByTime(previous)) {
    const scopes: (readonly string[])[] = [];
    const legacy: string[] = [];
    for (const { id, baseline } of round) {
      if (!baseline || !('currentPaths' in baseline)) {
        if (!id) return;
        legacy.push(id);
      } else if (unknown.length ? confirmed(baseline)
        : !baseline.reconfirmedDecisionIds && (!paths || canonicalJson(paths) === canonicalJson(baseline.previousPaths))) {
        scopes.push(baseline.currentPaths);
      }
    }
    if (scopes.length) {
      paths = scopes.length === 1 ? scopes[0] : [...new Set(scopes.flat())].sort();
      unknown.length = 0;
    }
    for (const id of legacy) unknown.push(id);
  }

  const baseline = saved?.baseline;
  const recorded = baseline && 'currentPaths' in baseline ? baseline : undefined;
  const proposal = saved ? recorded : recovery;
  if (unknown.length) {
    if (!proposal || !confirmed(proposal)) return;
    return { previousPaths: proposal.previousPaths, reconfirmedDecisionIds: unknown.sort() };
  }
  if (proposal?.reconfirmedDecisionIds) return;
  if (previous.length) return paths && { previousPaths: paths };
  if (saved) return recorded && { previousPaths: recorded.previousPaths };
  if (environment.kind === 'git') {
    const old = environment.previousPaths;
    if (old === 'unknown') return;
    if (old !== 'new') return { previousPaths: old };
  }
  return { previousPaths: [] };
}

// ファイル名は Unicode コードポイント、パスはディレクトリ区切りで照合する。
type Step = '*' | '**' | (
  (item: string, index: number, next: Set<number>, input: readonly string[]) => void
);

function accepts(input: readonly string[], steps: readonly Step[]): boolean {
  let positions = new Set([0]);
  for (const step of steps) {
    if (typeof step === 'function') {
      const next = new Set<number>();
      for (const index of positions) {
        const item = input[index];
        if (item !== undefined) step(item, index, next, input);
      }
      positions = next;
    } else {
      // ** は暗黙に隠しディレクトリへ入らない。ファイル名の途中の * は . も含む。
      for (const [index, item] of input.entries()) {
        if (positions.has(index) && (step === '*' || !item.startsWith('.'))) positions.add(index + 1);
      }
    }
  }
  return positions.has(input.length);
}

function glob(pattern: string) {
  const parts = pattern.split('/');
  if (parts.at(-1) === '**') parts.push('*');
  const segments: Step[] = [];
  for (const part of parts) {
    if (part === '**') {
      segments.push(part);
      continue;
    }
    const chars: Step[] = [];
    const tokens = part.match(/\[[^\[\]\\]+\]|\{[^{}]*\}|@\([^()]*\)|./gsu);
    if (!tokens) return;
    for (const token of tokens) {
      if (token === '*') chars.push(token);
      else if (token === '?') chars.push((_, i, next) => next.add(i + 1));
      else if (token.startsWith('[')) {
        let range: RegExp;
        try {
          range = new RegExp(token.replace('[!', '[^'), 'u');
        } catch {
          return;
        }
        chars.push((char, i, next) => {
          if (range.test(char)) next.add(i + 1);
        });
      } else {
        const choices = token.startsWith('{') ? token.slice(1, -1).split(',')
          : token.startsWith('@(') ? token.slice(2, -1).split('|') : [token];
        if (token.startsWith('{') && choices.length < 2) return;
        if (choices.some((text) => !text || /[{}()\[\]\\*?]/.test(text))) return;
        const alternatives = choices.map((text) => [...text]);
        chars.push((_, i, next, name) => {
          for (const text of alternatives) {
            if (text.every((char, offset) => name[i + offset] === char)) next.add(i + text.length);
          }
        });
      }
    }
    segments.push((name, i, next) => {
      if (name.startsWith('.') && !part.startsWith('.')) return;
      if (accepts([...name], chars)) next.add(i + 1);
    });
  }
  return (path: string) => accepts(path.split('/'), segments);
}

/** previous は Gate 2・一括承認の新しい順。時刻がない場合は同刻の集合とみなす。 */
export function reviewWatchPaths(
  snapshot: WatchSnapshot,
  currentPaths: readonly string[],
  previous: readonly Approval[] = [],
  saved?: Approval,
): WatchReview {
  const { environment, files, workspacePrefix = '' } = snapshot;
  if (environment.kind === 'unknown') return { ok: false, reason: 'environment_unknown' };
  if (files === 'unavailable') return { ok: false, reason: 'code_unavailable' };
  const scope = previousScope(previous, saved, snapshot);
  if (!scope) return { ok: false, reason: 'paths_unknown' };
  const method = environment.kind === 'non_git' ? 'raw' : 'git';
  const patterns = [...scope.previousPaths, ...currentPaths].map(glob);
  if (patterns.includes(undefined) || !/^(?:(?!\.{1,2}\/)[^/]+\/)*$/.test(workspacePrefix)) {
    return { ok: false, reason: 'paths_unknown' };
  }
  const hashes: Record<string, string> = Object.create(null);
  for (const file of files) {
    if (!file.path.startsWith(workspacePrefix)) continue;
    const path = file.path.slice(workspacePrefix.length);
    if (path.startsWith('qa/') || path.startsWith('.veridia/')) continue;
    if (patterns.some((match) => match?.(path))) hashes[path] = sha256(file.bytes);
  }
  const digest = sha256(canonicalJson({ method, ...scope, currentPaths, hashes }));
  return {
    ok: true,
    baseline: { method, ...scope, currentPaths, digest },
    matches: Object.keys(hashes).sort(),
  };
}
