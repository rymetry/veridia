import tseslint from 'typescript-eslint';
const developmentAssets = '/(^|[\\u002f\\u005c])\\.(agents|claude|codex)([\\u002f\\u005c]|$)/';
export default tseslint.config(
  {ignores: ['**/dist/**', '**/node_modules/**']},
  {files: ['packages/*/src/**/*.ts'], extends: [tseslint.configs.base], rules: {
    'no-eval': 'error', 'no-implied-eval': 'error', 'no-new-func': 'error',
    'no-restricted-globals': ['error', 'process', 'console', 'globalThis', 'global', 'require', 'module'],
    'no-restricted-syntax': ['error',
      {selector: "ImportExpression[source.type!='Literal']", message: '読み込み先を文字列で書く。変数では許可表で検査できない。'},
      {selector: "MemberExpression[object.name='Date'][property.name='now']", message: '時刻は context.now から受け取る。'},
      {selector: `Literal[value=${developmentAssets}]`, message: '開発専用の資産を参照しない。'},
      {selector: `TemplateElement[value.raw=${developmentAssets}]`, message: '開発専用の資産を参照しない。'},
    ],
  }},
  {files: ['packages/cli/src/bin.ts'], rules: {'no-restricted-globals': 'off'}},
);
