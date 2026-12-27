export const TIER_DIRECTORIES = [
  'qa/features', 'qa/exploratory', 'qa/questions', 'qa/defects', 'qa/incompleteness', 'qa/decisions',
  'qa/generated/proofs', 'qa/generated/briefs', 'qa/generated/specs',
] as const;
export const PROJECT_FILE = 'qa/project.yaml';
export const GIT_ATTRIBUTES_LINES = ['/qa/generated/** linguist-generated=true'] as const;
// ディレクトリ自体を無視すると、利用者が中のファイルを例外に指定できない。
export const GIT_IGNORE_LINES = ['/.veridia/*'] as const;
