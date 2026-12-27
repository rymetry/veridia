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
const restrictOpeners = (allowed) => ({
  'no-restricted-imports': [
    'error',
    {
      patterns: [
        {
          regex: '^@veridia/core$|/(index|artifact-store|initialize-workspace)\\.ts$',
          importNames: OPENERS.filter((opener) => !allowed.includes(opener)),
          message: '書き込みの入口は、決まったファイルだけが開く。',
        },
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
  ...Object.entries(OPENERS_BY_FILE).map(([file, openers]) => ({
    files: [file],
    rules: restrictOpeners(openers),
  })),
  // 検査の対象は .ts だけで、変異テストは、テストと型宣言に使われる名前のファイルを黙って除く。
  {
    files: [
      'packages/*/src/**/*.{mts,cts,tsx,js,mjs,cjs,jsx}',
      'packages/*/src/**/*.{test,spec}.*',
      'packages/*/src/**/*.d.ts',
      'packages/*/src/**/__tests__/**/*.ts',
    ],
    extends: [tseslint.configs.base],
    linterOptions: { noInlineConfig: true },
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'Program',
          message: '検査から漏れる名前なので、拡張子は .ts にし、test・spec・d を付けない。',
        },
      ],
    },
  },
  // process と実時計に触れてよいのは、起動口の2ファイルだけ。
  {
    files: ['packages/cli/src/{bin,main}.ts'],
    languageOptions: { globals: { process: 'readonly' } },
    rules: { 'no-restricted-syntax': ['error', ...everywhere] },
  },
);
