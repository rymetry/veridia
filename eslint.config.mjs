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
    selector: "ImportExpression[source.value='@veridia/core']",
    message: '書き込みの入口の検査をすり抜けるので、静的に読み込む。',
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

/** 書き込みの入口と、それを開いてよいファイル。コマンド本体は、起動する側から渡されたストアだけを使う。 */
const OPENERS = {
  openArtifactStore: 'packages/cli/src/run-cli.ts',
  initializeWorkspace: 'packages/cli/src/init-command.ts',
};
const restrictImports = (openers) => ({
  'no-restricted-imports': [
    'error',
    {
      paths: [
        {
          name: '@veridia/core',
          importNames: openers,
          message: '書き込みの入口は、決まったファイルだけが開く。',
        },
      ],
      patterns: [{ group: ['../*'], message: 'ほかのパッケージは、パッケージ名で読み込む。' }],
    },
  ],
});

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**'] },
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
      ...restrictImports(Object.keys(OPENERS)),
    },
  },
  ...Object.entries(OPENERS).map(([opener, file]) => ({
    files: [file],
    rules: restrictImports(Object.keys(OPENERS).filter((other) => other !== opener)),
  })),
  // 検査と変異テストの対象は .ts だけなので、ほかの拡張子のソースを置かせない。
  {
    files: ['packages/*/src/**/*.{mts,cts,tsx,js,mjs,cjs,jsx}'],
    extends: [tseslint.configs.base],
    linterOptions: { noInlineConfig: true },
    rules: {
      'no-restricted-syntax': [
        'error',
        { selector: 'Program', message: 'ソースの拡張子は .ts だけにする。' },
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
