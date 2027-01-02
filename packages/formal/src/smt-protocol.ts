import {
  decodeTypedModelValues,
  isSimpleSmtIdentifier,
  pairValue,
  parseSingle,
  parseSExprs,
  ProtocolError,
} from './sexpr.ts';
import type { QueryAnswer, SmtExpectedOutput, SmtQuery, SolverKind } from './types.ts';

export function handshakeFrame(kind: SolverKind, marker: string): string {
  return kind === 'native'
    ? `(get-info :name)\n(get-info :version)\n(echo "${marker}")\n`
    : JSON.stringify({ op: 'handshake', marker }) + '\n';
}

export function stepFrame(kind: SolverKind, marker: string, smt: string, reset: boolean): string {
  if (kind === 'wasm') return JSON.stringify({ op: 'step', reset, smt, marker }) + '\n';
  return (reset ? '(reset)\n' : '') + (smt ? smt + '\n' : '') + `(echo "${marker}")\n`;
}

export const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
export const MAX_QUERY_RLIMIT = 4_294_967_295;
export const DEFAULT_QUERY_RLIMIT = 1_000_000;

/** 先頭の `x.y.z`（先頭ゼロなし、直後は末尾または半角スペース）。この形でなければ `undefined`。 */
export function releaseOf(version: string): string | undefined {
  return /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?=$| )/.exec(version)?.[0];
}

/**
 * Z3 5.5 からは、文字列の中の繰り返しを畳んだまま値にし、それを使う Bool や Int の値も式のまま返す。
 * 検算に影響しないよう、値を読む間だけ展開させ、取得後に Z3 5.5.0 の既定値 2 へ戻す。
 * 出力上限と展開コストの両面から上限を 16 MiB とする（Bool・Int のみの取得でも 16 MiB 超の繰り返し展開は対象外）。
 * 4.15.4 のようにこの設定を知らずエラーを返す版があるので、5.5 以降と分かるときだけ送る。
 */
export function expandModelValues(getValue: string, version: string): string {
  const [major = 0, minor = 0] = releaseOf(version)?.split('.').map(Number) ?? [];
  if (major < 5 || (major === 5 && minor < 5)) return getValue;
  const limit = (count: number) => `(set-option :rewriter.max_power_expansion ${count})`;
  return [limit(MAX_STDOUT_BYTES), getValue, limit(2)].join('\n');
}

export function exitFrame(kind: SolverKind, marker: string): string {
  return kind === 'native'
    ? `(echo "${marker}")\n(exit)\n`
    : JSON.stringify({ op: 'exit', marker }) + '\n';
}

export class NonZ3Error extends Error {}

export function parseHandshake(text: string): string {
  const [first, second, ...extra] = parseSExprs(text);
  const name = pairValue(first, ':name');
  const version = pairValue(second, ':version');
  if (extra.length || typeof name !== 'object' || !('text' in name) ||
      typeof version !== 'object' || !('text' in version) || !version.text.trim()) {
    throw new ProtocolError('Z3 の初期応答が不正です。');
  }
  if (name.text !== 'Z3') throw new NonZ3Error('Z3 以外のソルバが応答しました。');
  return version.text;
}

const COMMAND_ARITY = new Map([
  ['declare-const', 2], ['declare-fun', 3], ['declare-sort', 2],
  ['declare-datatype', 2], ['declare-datatypes', 2],
  ['define-sort', 3], ['define-fun', 4],
  ['assert', 1],
]);

/** 片方の命令だけで決まる式がどちらの側にもあるので、`unknown` のときだけ次を試す。 */
const CHECK_ATTEMPTS = [
  { suffix: 'check-smt', operation: 'check-sat-using smt' },
  { suffix: 'check-sat', operation: 'check-sat' },
] as const;

export type QueryStepSuffix = (typeof CHECK_ATTEMPTS)[number]['suffix'] | 'value' | 'reason';

export interface QueryStep {
  readonly suffix: QueryStepSuffix;
  readonly operation: string;
  readonly reset: boolean;
  readonly smt: string;
}

function validateAndCopyOutputs(script: string, outputs: readonly SmtExpectedOutput[]): SmtExpectedOutput[] {
  for (const command of parseSExprs(script)) {
    if (!Array.isArray(command) || typeof command[0] !== 'string' ||
        COMMAND_ARITY.get(command[0]) !== command.length - 1) {
      throw new ProtocolError('許可されていない SMT 命令または引数です。');
    }
  }
  const names = new Set<string>();
  return outputs.map(({ name, sort }) => {
    if (!isSimpleSmtIdentifier(name) || names.has(name)) {
      throw new ProtocolError('モデル値の識別子が不正または重複しています。');
    }
    names.add(name);
    return {
      name,
      sort: sort.kind === 'enum' ? { kind: sort.kind, symbols: [...sort.symbols] } : { ...sort },
    };
  });
}

export async function executeQuery(
  { id, script, rlimit, outputs: requested = [] }: SmtQuery,
  step: (request: QueryStep) => Promise<string>,
): Promise<QueryAnswer> {
  if (!Number.isInteger(rlimit) || rlimit < 1 || rlimit > MAX_QUERY_RLIMIT) {
    throw new ProtocolError('クエリの rlimit が不正です。');
  }
  const outputs = validateAndCopyOutputs(script, requested);
  // Z3 のグローバル設定は、ネイティブの (reset) でも WASM のコンテキスト再作成でも初期化されない。
  // 前の問いの設定を引き継がないよう、問いに必要な設定は reset する試行ごとにすべて上書きする。
  const header = [
    `(set-option :rlimit ${rlimit})`,
    '(set-option :print-success false)',
    '(set-option :produce-models true)',
    '(set-option :warning false)',
    script,
  ].join('\n');
  for (const { suffix, operation } of CHECK_ATTEMPTS) {
    const status = parseSingle(await step({ suffix, operation, reset: true, smt: `${header}\n(${operation})` }));
    if (status === 'unsat') return { id, status };
    if (status === 'sat') {
      if (!outputs.length) return { id, status, values: {} };
      const names = outputs.map(({ name }) => name).join(' ');
      const values = await step({
        suffix: 'value', operation: 'get-value', reset: false, smt: `(get-value (${names}))`,
      });
      return { id, status, values: decodeTypedModelValues(values, outputs) };
    }
    if (status !== 'unknown') throw new ProtocolError('充足可能性の判定結果が不正です。');
  }
  const reply = await step({
    suffix: 'reason', operation: 'get-info :reason-unknown', reset: false, smt: '(get-info :reason-unknown)',
  });
  const reason = pairValue(parseSingle(reply), ':reason-unknown');
  if (Array.isArray(reason)) throw new ProtocolError('判定不能の理由が不正です。');
  return { id, status: 'solver_unknown', reason: typeof reason === 'string' ? reason : reason.text };
}

export const SMOKE_QUERIES: readonly SmtQuery[] = [
  {
    id: 'smoke-sat',
    script: '(declare-const x Int) (declare-const ok Bool) (declare-const tag String) ' +
      '(assert (= x 42)) (assert ok) (assert (= tag "veridia"))',
    rlimit: DEFAULT_QUERY_RLIMIT,
    outputs: [
      { name: 'x', sort: { kind: 'int' } },
      { name: 'ok', sort: { kind: 'bool' } },
      { name: 'tag', sort: { kind: 'string' } },
    ],
  },
  {
    id: 'smoke-isolation', script: '(declare-const x Bool) (assert (and x (not x)))',
    rlimit: DEFAULT_QUERY_RLIMIT,
  },
];

export function verifySmokeAnswers(
  answers: readonly QueryAnswer[],
): 'ready' | 'solver_unknown' | 'protocol_error' {
  const [first, second] = answers;
  if (answers.length !== 2 || first?.id !== 'smoke-sat' || second?.id !== 'smoke-isolation') {
    return 'protocol_error';
  }
  if (first.status === 'solver_unknown' || second.status === 'solver_unknown') return 'solver_unknown';
  if (first.status !== 'sat' || second.status !== 'unsat') return 'protocol_error';
  const { x, ok, tag } = first.values;
  return Object.keys(first.values).length === 3 &&
    x?.kind === 'int' && x.value === '42' &&
    ok?.kind === 'bool' && ok.value === true &&
    tag?.kind === 'string' && tag.value === 'veridia' ? 'ready' : 'protocol_error';
}
