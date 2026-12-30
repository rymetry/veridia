import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as esbuild, stop as stopEsbuild } from 'esbuild';
import ts from 'typescript';
import { expect, test } from 'vitest';
import { CLI_BUILD_OPTIONS } from '../../../build.mjs';
import { emptyWorkspace, parseLine, repository } from './streams.ts';

// ビルド済みの CLI を、別のプロセスとして起動する。先に pnpm build が必要。
const bundle = fileURLToPath(new URL('../dist/veridia.mjs', import.meta.url));
const direct = [
  '--experimental-strip-types',
  fileURLToPath(new URL('./run-directly.ts', import.meta.url)),
];
const { PATH, SystemRoot } = process.env;
const env = { PATH, SystemRoot };
const start = (cwd: string, ...argv: string[]) =>
  spawnSync(process.execPath, [bundle, ...argv], { cwd, env, encoding: 'utf8' });

function staticPropertyName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) {
    return name.text;
  }
  if (ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression)) {
    return name.expression.text;
  }
  return undefined;
}

function inspectBundleAst(text: string): {
  readonly externalSpecifiers: readonly string[];
  readonly forbidden: readonly string[];
} {
  const sourceFile = ts.createSourceFile(
    'veridia.mjs',
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const externalSpecifiers: string[] = [];
  const forbidden: string[] = [];
  const forbiddenProps = new Set(['createRequire', 'LOG_STREAM', 'LOG_TOKENS', '__require']);

  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && node.text === '__require') {
      forbidden.push(node.getText(sourceFile));
    } else if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      externalSpecifiers.push(node.moduleSpecifier.text);
    } else if (ts.isImportSpecifier(node)) {
      const imported = node.propertyName?.text ?? node.name.text;
      if (forbiddenProps.has(imported) || forbiddenProps.has(node.name.text)) {
        forbidden.push(node.getText(sourceFile));
      }
    } else if (ts.isBindingElement(node)) {
      const propName =
        node.propertyName === undefined
          ? ts.isIdentifier(node.name)
            ? node.name.text
            : undefined
          : staticPropertyName(node.propertyName);
      if (propName !== undefined && forbiddenProps.has(propName)) {
        forbidden.push(node.getText(sourceFile));
      }
    } else if (ts.isPropertyAssignment(node)) {
      const propName = staticPropertyName(node.name);
      if (propName !== undefined && forbiddenProps.has(propName)) {
        forbidden.push(node.getText(sourceFile));
      }
    } else if (
      ts.isShorthandPropertyAssignment(node) &&
      forbiddenProps.has(node.name.text)
    ) {
      forbidden.push(node.getText(sourceFile));
    } else if (ts.isCallExpression(node)) {
      if (
        node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          (node.expression.text === 'require' || node.expression.text === '__require'))
      ) {
        if (ts.isIdentifier(node.expression) && node.expression.text === '__require') {
          forbidden.push(node.getText(sourceFile));
        } else {
          const [arg] = node.arguments;
          if (arg !== undefined && ts.isStringLiteralLike(arg)) {
            externalSpecifiers.push(arg.text);
          } else {
            forbidden.push(node.getText(sourceFile));
          }
        }
      } else if (ts.isIdentifier(node.expression) && forbiddenProps.has(node.expression.text)) {
        forbidden.push(node.getText(sourceFile));
      }
    } else if (ts.isPropertyAccessExpression(node) && forbiddenProps.has(node.name.text)) {
      forbidden.push(node.getText(sourceFile));
    } else if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      forbiddenProps.has(node.argumentExpression.text)
    ) {
      forbidden.push(node.getText(sourceFile));
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return { externalSpecifiers, forbidden };
}

test('the bundle is below the size limit, and does not refer to development assets', async () => {
  const code = await readFile(bundle);
  const text = code.toString();
  expect(code.length).toBeGreaterThan(0);
  expect(code.length).toBeLessThan(600_000);
  expect(text).not.toMatch(/\.(agents|claude|codex)\b/);

  // 構文解析でバンドル内の全外部依存（複数行 import / 動的 import / require）とデバッグ環境変数参照を検証する。
  const { externalSpecifiers, forbidden } = inspectBundleAst(text);
  expect(externalSpecifiers.length).toBeGreaterThan(0);
  expect(externalSpecifiers.filter((name) => !isBuiltin(name))).toEqual([]);
  expect(forbidden).toEqual([]);

  // AST 検査自体が別名 import・名前空間経由・各種分割代入・複数行 import・esbuild 変換後 __require を検出し、コメントを誤爆しないことを検証する。
  expect(inspectBundleAst('// createRequire LOG_STREAM LOG_TOKENS\nimport "node:fs";\n')).toEqual({
    externalSpecifiers: ['node:fs'],
    forbidden: [],
  });
  expect(
    inspectBundleAst(
      'import { createRequire as make } from "node:module";\nconst load = make(import.meta.url);\n',
    ).forbidden,
  ).not.toEqual([]);
  expect(
    inspectBundleAst('import * as mod from "node:module";\nmod.createRequire(import.meta.url);\n')
      .forbidden,
  ).not.toEqual([]);
  expect(
    inspectBundleAst('const { LOG_STREAM, LOG_TOKENS: debug } = process.env;\n').forbidden,
  ).toHaveLength(2);
  expect(
    inspectBundleAst(
      'const { ["LOG_STREAM"]: a, [`LOG_TOKENS`]: b } = process.env;\n({ LOG_TOKENS: a, ["LOG_STREAM"]: b } = process.env);\nlet LOG_STREAM;\n({ LOG_STREAM } = process.env);\n',
    ).forbidden,
  ).toHaveLength(5);
  expect(
    inspectBundleAst('import {\n  x,\n} from "external-pkg";\nrequire(dyn);\n'),
  ).toEqual({
    externalSpecifiers: ['external-pkg'],
    forbidden: ['require(dyn)'],
  });

  // 実際の esbuild ビルド設定が動的 require をエラー拒否し、変換後コードの __require も AST 検査で捕捉できることを検証する。
  const dynamicRequireSource =
    'import { basename } from "node:path";\nexport const use = (name) => require(basename(name));\n';
  const { entryPoints: _e, outfile: _o, ...sharedBuildOptions } = CLI_BUILD_OPTIONS;
  try {
    await expect(
      esbuild({
        ...sharedBuildOptions,
        stdin: { contents: dynamicRequireSource, resolveDir: process.cwd(), loader: 'js' },
        write: false,
        logLevel: 'silent',
      }),
    ).rejects.toThrow(/unsupported-require-call|require/i);

    const builtWithoutOverride = await esbuild({
      ...sharedBuildOptions,
      logOverride: undefined,
      stdin: { contents: dynamicRequireSource, resolveDir: process.cwd(), loader: 'js' },
      write: false,
      logLevel: 'silent',
    });
    const builtText = builtWithoutOverride.outputFiles?.[0]?.text ?? '';
    expect(inspectBundleAst(builtText).forbidden).toContain('__require(basename(name))');

    // 間接参照（const load = require; load(...)）も esbuild 変換後の __require 識別子参照として AST 検査で捕捉する。
    const indirectRequireSource =
      'import { basename } from "node:path";\nconst load = require;\nexport const use = (name) => load(basename(name));\n';
    const builtIndirect = await esbuild({
      ...sharedBuildOptions,
      stdin: { contents: indirectRequireSource, resolveDir: process.cwd(), loader: 'js' },
      write: false,
      logLevel: 'silent',
    });
    const builtIndirectText = builtIndirect.outputFiles?.[0]?.text ?? '';
    expect(inspectBundleAst(builtIndirectText).forbidden).toContain('__require');
  } finally {
    // Windows では常駐する esbuild 子プロセスが一時作業ディレクトリを掴んだままになり後片付けが EBUSY になるため明示終了する。
    await stopEsbuild();
  }
});

test('the bundle initializes the directory it is started in', async () => {
  const { cwd } = await repository();
  const text = start(cwd, 'init');
  expect({ status: text.status, stderr: text.stderr }).toEqual({ status: 0, stderr: '' });
  expect(text.stdout).toContain('created\tqa/project.yaml\n');
  const json = start(cwd, 'init', '--json');
  expect({ status: json.status, stderr: json.stderr }).toEqual({ status: 0, stderr: '' });
  expect(parseLine(json.stdout)).toMatchObject({ ok: true, command: 'init' });
  expect((await readdir(cwd)).sort()).toEqual(['.git', '.gitattributes', '.gitignore', 'qa']);
  expect((await readdir(join(cwd, 'qa'))).sort()).toEqual([
    '.gitattributes',
    'decisions',
    'defects',
    'exploratory',
    'features',
    'generated',
    'incompleteness',
    'project.yaml',
    'questions',
  ]);
});

test('the bundle exits with 2 for a usage error', async () => {
  const cwd = await emptyWorkspace();
  const { status, stdout, stderr } = start(cwd, 'unknown');
  expect({ status, stdout, stderr }).toEqual({
    status: 2,
    stdout: '',
    stderr: 'USAGE: 使い方: veridia init|check [--json]\n',
  });
  expect(await readdir(cwd)).toEqual([]);
});

test('the bundle runs check --json on valid and failing workspaces', async () => {
  const validCwd = await emptyWorkspace();
  await mkdir(join(validCwd, 'qa/features'), { recursive: true });
  await writeFile(
    join(validCwd, 'qa/project.yaml'),
    [
      'schemaVersion: 1',
      'valueProfile:',
      '  impact:',
      '    1: 表示の乱れ',
      '    2: 操作のやり直し',
      '    3: 一部の機能が使えない',
      '    4: 多くの利用者が使えない',
      '    5: 金額の誤請求',
      'allowedEnvironments: []',
      'commonAssumptions: []',
      'exitCriteria: []',
      '',
    ].join('\n'),
  );
  await writeFile(
    join(validCwd, 'qa/features/light-banner.yaml'),
    [
      'schemaVersion: 1',
      'featureId: FEAT-light-banner',
      'title: お知らせバナー表示',
      'watchPaths:',
      '  - src/banner/**',
      'tailoring: light-brief',
      'requirements:',
      '  - id: REQ-banner-01',
      '    summary: バナー文言を表示する',
      '    risk:',
      '      impact: 1',
      '      probability: 2',
      '',
    ].join('\n'),
  );

  const passed = start(validCwd, 'check', '--json');
  expect({ status: passed.status, stderr: passed.stderr }).toEqual({ status: 0, stderr: '' });
  const expectedValidOutput = {
    ok: true,
    command: 'check',
    data: {
      checked: {
        project: 1,
        features: 1,
        exploratory: 0,
        questions: 0,
        defects: 0,
        incompleteness: 0,
        decisions: 0,
      },
      diagnostics: [],
    },
  };
  expect(parseLine(passed.stdout)).toEqual(expectedValidOutput);

  // 親ディレクトリに node_modules がない独立配置でも動き、LOG_STREAM / LOG_TOKENS 設定下でも JSON を汚さない。
  const standaloneDir = await emptyWorkspace();
  const standaloneBundle = join(standaloneDir, 'veridia.mjs');
  await copyFile(bundle, standaloneBundle);
  const debugEnv = { ...env, LOG_STREAM: '1', LOG_TOKENS: '1' };
  const isolated = spawnSync(process.execPath, [standaloneBundle, 'check', '--json'], {
    cwd: validCwd,
    env: debugEnv,
    encoding: 'utf8',
  });
  expect({ status: isolated.status, stderr: isolated.stderr }).toEqual({ status: 0, stderr: '' });
  expect(parseLine(isolated.stdout)).toEqual(expectedValidOutput);

  // ソース実行の runCli と公開 checkWorkspace API でも LOG_STREAM / LOG_TOKENS による標準出力露出が起きない。
  // Node 22.13.0 では --experimental-strip-types が ExperimentalWarning を stderr へ出すため、テスト用子プロセスのみ抑制する。
  const directRun = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', ...direct, 'check', '--json'],
    {
      cwd: validCwd,
      env: debugEnv,
      encoding: 'utf8',
    },
  );
  expect({ status: directRun.status, stderr: directRun.stderr }).toEqual({ status: 0, stderr: '' });
  expect(parseLine(directRun.stdout)).toEqual(expectedValidOutput);

  const coreEntry = new URL('../../core/src/index.ts', import.meta.url).href;
  const apiProbe = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      '--input-type=module',
      '-e',
      `import { checkWorkspace, openArtifactReader } from ${JSON.stringify(coreEntry)}; const r = await checkWorkspace(await openArtifactReader(process.cwd())); if (r.diagnostics.length !== 0) process.exit(1);`,
    ],
    { cwd: validCwd, env: debugEnv, encoding: 'utf8' },
  );
  expect({ status: apiProbe.status, stdout: apiProbe.stdout, stderr: apiProbe.stderr }).toEqual({
    status: 0,
    stdout: '',
    stderr: '',
  });

  await mkdir(join(validCwd, 'qa/questions'), { recursive: true });
  await writeFile(
    join(validCwd, 'qa/questions/Q-missing.yaml'),
    [
      'schemaVersion: 1',
      'id: Q-missing',
      'feature: FEAT-light-banner',
      'requirements:',
      '  - REQ-nonexistent',
      'scope: plan',
      'source: undefined_spec',
      'question: バナーを閉じるボタンは必要か',
      'status: open',
      '',
    ].join('\n'),
  );

  const failed = start(validCwd, 'check', '--json');
  expect({ status: failed.status, stderr: failed.stderr }).toEqual({ status: 1, stderr: '' });
  expect(parseLine(failed.stdout)).toEqual({
    ok: false,
    command: 'check',
    data: {
      checked: {
        project: 1,
        features: 1,
        exploratory: 0,
        questions: 1,
        defects: 0,
        incompleteness: 0,
        decisions: 0,
      },
      diagnostics: [
        {
          code: 'undefined_reference',
          path: 'qa/questions/Q-missing.yaml',
          line: 5,
          pointer: '/requirements/0',
          message: expect.any(String),
        },
      ],
    },
  });
});

test.skipIf(process.platform === 'win32')('the bundle can be started by its name', async () => {
  const cwd = await emptyWorkspace();
  const path = [dirname(process.execPath), PATH].join(delimiter);
  const { error, status } = spawnSync(bundle, ['unknown'], { cwd, env: { ...env, PATH: path } });
  expect({ error, status }).toEqual({ error: undefined, status: 2 });
});

test.skipIf(process.platform === 'win32')(
  'the bundle exits with 3 when its output is closed or its directory is gone',
  async () => {
    const cwd = await emptyWorkspace();
    const shell = (script: string) =>
      spawnSync('bash', ['-c', script, 'bash', process.execPath, bundle], {
        cwd,
        env,
        encoding: 'utf8',
      });
    expect(shell('"$1" "$2" init --json | true; echo "${PIPESTATUS[0]}"').stdout).toBe('3\n');
    const gone = shell('mkdir d && cd d && rmdir ../d && "$1" "$2" init --json; echo "$?"');
    const [report, status] = gone.stdout.split('\n');
    expect(JSON.parse(report!)).toMatchObject({
      ok: false,
      command: null,
      error: { code: 'INTERNAL' },
    });
    expect(status).toBe('3');
  },
);

test.skipIf(process.platform === 'win32').each([
  ['the bundle, stdout', [bundle], 'printf %01000d 0; "$@" init --json', '>'],
  ['the bundle, stderr', [bundle], 'printf %01000d 0 >&2; "$@" unknown', '2>'],
  ['runCli, stdout', direct, 'printf %01000d 0; "$@" init --json', '>'],
  ['runCli, stderr', direct, 'printf %01000d 0 >&2; "$@" unknown', '2>'],
])(
  'a report of which only a part fits into the file is a failure: %s',
  async (_, program, commands, redirection) => {
    const cwd = await emptyWorkspace();
    // 1つのファイルの大きさを1024バイトまでにする。容量が足りないディスクと同じく、入る分だけが書かれる。
    // 先に1000バイトを書いた出力先を、そのまま引き継がせる。追記で開き直すと、macOS では途中まで書かれる状態にならない。
    const script = `ulimit -f 1; { ${commands}; } ${redirection} output; echo "$?"`;
    const { stdout } = spawnSync('bash', ['-c', script, 'bash', process.execPath, ...program], {
      cwd,
      env,
      encoding: 'utf8',
    });
    expect(stdout).toBe('3\n');
    expect(await readFile(join(cwd, 'output'))).toHaveLength(1024);
  },
);
