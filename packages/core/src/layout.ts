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

/** init が作るディレクトリ。親から並べる。 */
export const STANDARD_DIRECTORIES: readonly string[] = [
  'qa',
  'qa/generated',
  ...ARTIFACT_DIRECTORIES,
];

export const PROJECT_FILE = 'qa/project.yaml';
export const IGNORE_FILE = '.gitignore';
export const ATTRIBUTES_FILE = '.gitattributes';
export const ARTIFACT_ATTRIBUTES_FILE = 'qa/.gitattributes';
export const TEMPORARY_PREFIX = '.veridia-tmp-';

/** 足す行と、利用者が同じ目的ですでに書いていそうな行。どちらかがあれば足さない。効いているかは、最後に Git で確かめる。 */
export type Setting = {
  readonly lines: readonly string[];
  readonly equivalents?: readonly string[];
};

const TEMPORARY_EXAMPLE = `${TEMPORARY_PREFIX}example`;

/** examples は、その設定が無視するものの例。 */
export const IGNORE_SETTINGS: readonly {
  readonly examples: readonly string[];
  readonly setting: Setting;
}[] = [
  {
    examples: ['.veridia/index.sqlite', '.veridia/index.sqlite-wal', '.veridia/index.sqlite-shm'],
    setting: {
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
  },
  { examples: [TEMPORARY_EXAMPLE], setting: { lines: [`/${TEMPORARY_PREFIX}*`] } },
  {
    examples: STANDARD_DIRECTORIES.map((directory) => `${directory}/${TEMPORARY_EXAMPLE}`),
    setting: { lines: [`/qa/**/${TEMPORARY_PREFIX}*`] },
  },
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
