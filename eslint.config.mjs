import tseslint from 'typescript-eslint';

const PATH_SEPARATOR = '[\\u002f\\u005c]';
const DEVELOPMENT_ASSET = `/(^|${PATH_SEPARATOR})\\.(agents|claude|codex)(${PATH_SEPARATOR}|$)/`;
const DECLARATION_MESSAGE = '宣言だけの変数や型を書かない。グローバルの許可表をすり抜ける。';
const ASSET_MESSAGE = '開発専用の資産を参照しない。';
const CLOCK_MESSAGE = '時刻は context.now から受け取る。';

const everywhere = [
  { selector: '[declare=true]', message: DECLARATION_MESSAGE },
  {
    selector: "ImportExpression[source.type!='Literal']",
    message: '読み込み先を文字列で書く。変数では許可表で検査できない。',
  },
  {
    selector: 'ImportExpression[source.value=/^(\\.|@veridia)/]',
    message:
      'このリポジトリのコードは静的に読み込む。書き込みの入口の検査は、静的な読み込みだけを見る。',
  },
  { selector: `Literal[value=${DEVELOPMENT_ASSET}]`, message: ASSET_MESSAGE },
  { selector: `TemplateElement[value.raw=${DEVELOPMENT_ASSET}]`, message: ASSET_MESSAGE },
];
const outsideEntryPoint = [
  { selector: "MemberExpression[object.name='Date'][property.name='now']", message: CLOCK_MESSAGE },
  { selector: "NewExpression[callee.name='Date'][arguments.length=0]", message: CLOCK_MESSAGE },
  { selector: "CallExpression[callee.name='Date']", message: CLOCK_MESSAGE },
  {
    selector: "MemberExpression[object.name='Math'][property.name='random']",
    message: '乱数は node:crypto を使う。',
  },
];

/** 書き込みの入口。コマンド本体や core の処理は、起動する側から渡されたストアだけを使う。 */
const OPENERS = [
  'createArtifactStore',
  'openArtifactStore',
  'openInitialStore',
  'initializeWorkspace',
];
/** 入口を読み込んでよいファイルと、その入口。 */
const OPENERS_BY_FILE = {
  'packages/core/src/index.ts': ['openArtifactStore', 'initializeWorkspace'],
  'packages/core/src/initialize-workspace.ts': ['openInitialStore'],
  'packages/cli/src/run-cli.ts': ['openArtifactStore'],
  'packages/cli/src/init-command.ts': ['initializeWorkspace'],
};
const PUBLIC_ENTRY = '^@veridia/core$';
/** core の中から見た、入口のあるファイル。src の直下にあるものだけを指す。 */
const OWN_ENTRIES = '^(\\.\\.?/)+(src/)?(index|artifact-store|initialize-workspace)\\.ts$';
const FORMAL_ENTRY = '^@veridia/formal$';
const SOLVER_ENTRY = '^(\\.\\.?/)+(src/)?(index|setup-solver)\\.ts$';
const restrictOpeners = (allowed, entries = PUBLIC_ENTRY, solver = FORMAL_ENTRY) => ({
  'no-restricted-imports': [
    'error',
    {
      patterns: [
        {
          // .js と書いても .ts のファイルが読み込まれ、下の検査をすり抜ける。
          regex: '^\\.(?!.*\\.ts$)',
          message: '相対パスは、実際のファイル名のとおり .ts まで書く。',
        },
        {
          regex: entries,
          importNames: OPENERS.filter((opener) => !allowed.includes(opener)),
          message: '書き込みの入口は、決まったファイルだけが開く。',
        },
        ...(solver ? [{
          regex: solver,
          importNames: ['setupSolver'],
          message: 'ソルバの導入は Core のワークスペース検査を通す。',
        }] : []),
      ],
    },
  ],
});

export default tseslint.config(
  { ignores: ['packages/*/dist/**'] },
  {
    files: ['packages/*/src/**/*.ts'],
    extends: [tseslint.configs.base],
    languageOptions: {
      parserOptions: { tsconfigRootDir: import.meta.dirname },
      // 使ってよいグローバルの許可表。ここにない名前は no-undef が拒否する。
      globals: { Buffer: 'readonly' },
    },
    linterOptions: { noInlineConfig: true },
    rules: {
      'no-undef': 'error',
      'no-eval': 'error',
      'no-new-func': 'error',
      'no-restricted-globals': ['error', 'globalThis'],
      'no-restricted-syntax': ['error', ...everywhere, ...outsideEntryPoint],
      ...restrictOpeners([]),
    },
  },
  {
    files: ['packages/core/src/**/*.ts'],
    rules: restrictOpeners([], `${PUBLIC_ENTRY}|${OWN_ENTRIES}`),
  },
  {
    files: ['packages/core/src/prepare-solver.ts'],
    rules: restrictOpeners([], `${PUBLIC_ENTRY}|${OWN_ENTRIES}`, null),
  },
  {
    files: ['packages/formal/src/**/*.ts'],
    ignores: ['packages/formal/src/index.ts'],
    rules: restrictOpeners([], PUBLIC_ENTRY, `${FORMAL_ENTRY}|${SOLVER_ENTRY}`),
  },
  ...Object.entries(OPENERS_BY_FILE).map(([file, openers]) => ({
    files: [file],
    rules: restrictOpeners(openers, `${PUBLIC_ENTRY}|${OWN_ENTRIES}`),
  })),
  // process と実時計に触れてよいのは、起動口の2ファイルだけ。
  {
    files: ['packages/cli/src/{bin,main}.ts'],
    languageOptions: { globals: { process: 'readonly' } },
    rules: { 'no-restricted-syntax': ['error', ...everywhere] },
  },
);
