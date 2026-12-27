export const TIER_DIRECTORIES = [
  'qa/features', 'qa/exploratory', 'qa/questions', 'qa/defects', 'qa/incompleteness', 'qa/decisions',
  'qa/generated/proofs', 'qa/generated/briefs', 'qa/generated/specs',
] as const;
export const PROJECT_FILE = 'qa/project.yaml';
export const TEMPORARY_PREFIX = '.veridia-tmp-';
/** 足す行と、それと同じ目的で利用者がすでに書いていそうな行。どれかがあれば足さない。効いているかは最後に Git で確かめる。 */
export type Setting = {readonly lines: readonly string[]; readonly equivalents: readonly string[]};
export const IGNORE_SETTINGS: readonly Setting[] = [
  // 中のファイルだけを無視する。ディレクトリまで無視すると、利用者が入れ子のファイルを例外にできない。
  {lines: ['/.veridia/**', '!/.veridia/**/'], equivalents: ['/.veridia/', '.veridia/', '/.veridia', '.veridia', '/.veridia/*', '.veridia/*', '.veridia/**']},
  {lines: [`/${TEMPORARY_PREFIX}*`, `/qa/**/${TEMPORARY_PREFIX}*`], equivalents: []},
];
export const ATTRIBUTE_SETTINGS: readonly Setting[] = [
  {lines: ['/qa/generated/** linguist-generated=true'], equivalents: ['/qa/generated/** linguist-generated', 'qa/generated/** linguist-generated=true', 'qa/generated/** linguist-generated']},
];
// 承認と生成物はファイルのハッシュで確かめる。Git の改行変換で中身が変わると、誰も編集していなくても失効する。
export const ARTIFACT_ATTRIBUTE_SETTINGS: readonly Setting[] = [{lines: ['* -text'], equivalents: []}];
