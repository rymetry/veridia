import tseslint from 'typescript-eslint';
const developmentAssets = '/(^|[\\u002f\\u005c])\\.(agents|claude|codex)([\\u002f\\u005c]|$)/';
const reading = [
  {selector: '[declare=true]', message: '宣言だけの変数や型を書かない。グローバルの許可表をすり抜ける。'},
  {selector: "ImportExpression[source.type!='Literal']", message: '読み込み先を文字列で書く。変数では許可表で検査できない。'},
  {selector: "ImportExpression[source.value='@veridia/core']", message: '書き込みの入口の検査をすり抜けるので、静的に読み込む。'},
  {selector: `Literal[value=${developmentAssets}]`, message: '開発専用の資産を参照しない。'},
  {selector: `TemplateElement[value.raw=${developmentAssets}]`, message: '開発専用の資産を参照しない。'},
];
const clock = [
  {selector: "MemberExpression[object.name='Date'][property.name='now']", message: '時刻は context.now から受け取る。'},
  {selector: "NewExpression[callee.name='Date'][arguments.length=0]", message: '時刻は context.now から受け取る。'},
  {selector: "CallExpression[callee.name='Date']", message: '時刻は context.now から受け取る。'},
  {selector: "MemberExpression[object.name='Math'][property.name='random']", message: '乱数は node:crypto を使う。'},
];
// 書き込みの入口を開いてよいファイル。コマンド本体は、起動する側から渡されたストアだけを使う。
const openers = {openArtifactStore: 'packages/cli/src/run-cli.ts', initializeWorkspace: 'packages/cli/src/init-command.ts'};
const refuse = (names) => ({'no-restricted-imports': ['error', {paths: [{name: '@veridia/core', importNames: names, message: '書き込みの入口は、決まったファイルだけが開く。'}], patterns: [{group: ['../*'], message: 'ほかのパッケージは、パッケージ名で読み込む。'}]}]});
export default tseslint.config(
  {ignores: ['**/dist/**', '**/node_modules/**']},
  {
    files: ['packages/*/src/**/*.ts'],
    extends: [tseslint.configs.base],
    // 使ってよいグローバルの許可表。ここにない名前は no-undef が拒否する。
    languageOptions: {globals: {Buffer: 'readonly'}},
    linterOptions: {noInlineConfig: true},
    rules: {
      'no-undef': 'error', 'no-eval': 'error', 'no-new-func': 'error',
      'no-restricted-globals': ['error', 'globalThis'],
      'no-restricted-syntax': ['error', ...reading, ...clock],
      'no-restricted-imports': ['error', {patterns: [{group: ['../*'], message: 'ほかのパッケージは、パッケージ名で読み込む。'}]}],
    },
  },
  {files: ['packages/cli/src/**/*.ts'], rules: refuse(Object.keys(openers))},
  ...Object.entries(openers).map(([name, file]) => ({files: [file], rules: refuse(Object.keys(openers).filter((other) => other !== name))})),
  // 検査と変異テストの対象は .ts だけなので、ほかの拡張子のソースを置かせない。
  {files: ['packages/*/src/**/*.{mts,cts,tsx,js,mjs,cjs,jsx}'], extends: [tseslint.configs.base], rules: {'no-restricted-syntax': ['error', {selector: 'Program', message: 'ソースの拡張子は .ts だけにする。'}]}},
  // process と実時計に触れてよいのは、起動口の2ファイルだけ。
  {files: ['packages/cli/src/{bin,main}.ts'], languageOptions: {globals: {process: 'readonly'}}, rules: {'no-restricted-syntax': ['error', ...reading]}},
);
