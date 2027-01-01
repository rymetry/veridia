/**
 * 成果物の置き場所と、そこに作られるファイルの例。例は、Git の設定が効くかを調べるのに使う。
 * 利用者は Q-*.yaml のような標準の名前で指定を書くので、例もその名前に合わせる。
 */
export const ARTIFACT_EXAMPLES = {
  'qa/features': 'example.yaml',
  'qa/exploratory': 'example.md',
  'qa/questions': 'Q-000000.yaml',
  'qa/defects': 'BUG-000000.yaml',
  'qa/incompleteness': 'INC-000000.yaml',
  'qa/decisions': 'GATE2-example.yaml',
  'qa/generated/proofs': 'example.proof.json',
  'qa/generated/briefs': 'example.brief.md',
  'qa/generated/specs': 'example.scenarios.md',
} as const;
export type ArtifactDirectory = keyof typeof ARTIFACT_EXAMPLES;
export const ARTIFACT_DIRECTORIES = Object.keys(ARTIFACT_EXAMPLES) as ArtifactDirectory[];

// カテゴリの順序は識別子が重複したときに優先する定義を決める。
export const TIER1_DIRECTORIES = [
  { category: 'features', directory: 'qa/features', pattern: /\.yaml$/ },
  { category: 'exploratory', directory: 'qa/exploratory', pattern: /\.md$/ },
  { category: 'questions', directory: 'qa/questions', pattern: /^Q-.*\.yaml$/ },
  { category: 'incompleteness', directory: 'qa/incompleteness', pattern: /^INC-.*\.yaml$/ },
  { category: 'decisions', directory: 'qa/decisions', pattern: /^GATE.*\.yaml$/ },
  { category: 'defects', directory: 'qa/defects', pattern: /^BUG-.*\.yaml$/ },
] as const satisfies readonly { category: string; directory: ArtifactDirectory; pattern: RegExp }[];

export function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** init が作るディレクトリ。親から並べる。 */
export const STANDARD_DIRECTORIES: readonly string[] = [
  'qa',
  'qa/generated',
  ...ARTIFACT_DIRECTORIES,
];

export const PROJECT_FILE = 'qa/project.yaml';

export function outsideCodeScope(path: string) {
  return path.startsWith('qa/') || path.startsWith('.veridia/');
}

export const IGNORE_FILE = '.gitignore';
export const ATTRIBUTES_FILE = '.gitattributes';
export const ARTIFACT_ATTRIBUTES_FILE = 'qa/.gitattributes';
export const TEMPORARY_PREFIX = '.veridia-tmp-';

/** 足す行と、利用者が同じ目的ですでに書いていそうな行。どちらかがあれば足さない。効いているかは、最後に Git で確かめる。 */
export type Setting = {
  readonly lines: readonly string[];
  readonly equivalents?: readonly string[];
};

export const IGNORE_SETTINGS: readonly Setting[] = [
  {
    // 中のファイルだけを無視する。ディレクトリまで無視すると、利用者が入れ子のファイルを例外にできない。
    lines: ['/.veridia/**', '!/.veridia/**/'],
    equivalents: [
      '/.veridia/**',
      '/.veridia/',
      '.veridia/',
      '/.veridia',
      '.veridia',
      '/.veridia/*',
      '.veridia/*',
      '.veridia/**',
    ],
  },
  { lines: [`/${TEMPORARY_PREFIX}*`] },
  { lines: [`/qa/**/${TEMPORARY_PREFIX}*`] },
];

export function indexPaths(tmpRelative: string): string[] {
  return ['.veridia/index.sqlite', '.veridia/index.lock', tmpRelative].flatMap((path) => [
    path, `${path}-wal`, `${path}-shm`, `${path}-journal`,
  ]);
}

/** 無視するファイルの例。 */
export const LOCAL_FILES = [
  ...indexPaths(`.veridia/${TEMPORARY_PREFIX}00000000-0000-0000-0000-000000000000`),
  ...['.', ...STANDARD_DIRECTORIES].map((directory) => `${directory}/${TEMPORARY_PREFIX}example`),
];

export const ATTRIBUTE_SETTINGS: readonly Setting[] = [
  {
    lines: ['/qa/generated/** linguist-generated=true'],
    equivalents: [
      '/qa/generated/** linguist-generated',
      'qa/generated/** linguist-generated=true',
      'qa/generated/** linguist-generated',
    ],
  },
];

/**
 * 承認と生成物は、ファイルのハッシュで確かめる。Git の改行変換で中身が変わると、誰も編集していなくても失効する。
 * qa/ には利用者のほかのファイルもありうるので、成果物の場所だけを変換から外す。
 */
export const BYTE_SETTINGS: readonly { readonly example: string; readonly setting: Setting }[] = [
  { example: PROJECT_FILE, setting: { lines: ['/project.yaml -text'] } },
  ...ARTIFACT_DIRECTORIES.map((directory) => ({
    example: `${directory}/${ARTIFACT_EXAMPLES[directory]}`,
    setting: { lines: [`${directory.slice('qa'.length)}/** -text`] },
  })),
];
