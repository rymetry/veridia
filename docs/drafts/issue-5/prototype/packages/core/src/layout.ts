export const TIER_DIRECTORIES = [
  'qa/features', 'qa/exploratory', 'qa/questions', 'qa/defects', 'qa/incompleteness', 'qa/decisions',
  'qa/generated/proofs', 'qa/generated/briefs', 'qa/generated/specs',
] as const;
export const PROJECT_FILE = 'qa/project.yaml';
export const GIT_ATTRIBUTES_LINES = ['/qa/generated/** linguist-generated=true'] as const;
export const TEMPORARY_PREFIX = '.veridia-tmp-';
// 中のファイルだけを無視する。ディレクトリまで無視すると、利用者が入れ子のファイルを例外にできない。
export const GIT_IGNORE_LINES = ['/.veridia/**', '!/.veridia/**/', `${TEMPORARY_PREFIX}*`] as const;
