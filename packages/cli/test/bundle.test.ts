import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build as esbuild, stop as stopEsbuild } from 'esbuild';
import ts from 'typescript';
import { expect, test } from 'vitest';
import { CLI_BUILD_OPTIONS } from '../../../build.mjs';
import { emptyWorkspace, parseLine, repository, snapshot } from './streams.ts';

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
const execFileAsync = promisify(execFile);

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
  expect(code.length).toBeLessThan(1_000_000);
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
    stderr: 'USAGE: 使い方: veridia init|check|status|setup-solver|review [--json]\n',
  });
  expect(await readdir(cwd)).toEqual([]);
});

test('the bundle rejects a repeated --json before init writes anything', async () => {
  const cwd = await emptyWorkspace();
  const { status, stdout, stderr } = start(cwd, '--json', 'init', '--json');
  expect({ status, stderr }).toEqual({ status: 2, stderr: '' });
  expect(parseLine(stdout)).toEqual({
    ok: false, command: null,
    error: { code: 'USAGE', message: '--json は一度だけ指定できます。', details: {} },
  });
  expect(await readdir(cwd)).toEqual([]);
});

test('bundled review leaves Git, artifacts and both cold and stale indexes untouched', async () => {
  const cwd = await emptyWorkspace();
  const HOME = await emptyWorkspace();
  const isolated = {
    ...env, HOME, GIT_CONFIG_GLOBAL: join(HOME, 'global'), GIT_CONFIG_SYSTEM: join(HOME, 'system'),
    GIT_ATTR_NOSYSTEM: '1',
  };
  const options = { cwd, env: isolated };
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [bundle, ...args], { ...options, encoding: 'utf8' });
  execFileSync('git', ['init', '-q'], options);
  expect(run('init').status).toBe(0);
  await writeFile(join(cwd, 'qa/project.yaml'), JSON.stringify({
    schemaVersion: 1, valueProfile: { impact: { 1: '軽微', 2: '小', 3: '中', 4: '大', 5: '重大' } },
    commonAssumptions: [], allowedEnvironments: [], exitCriteria: [],
  }));
  await writeFile(join(cwd, 'qa/features/order.yaml'), JSON.stringify({
    schemaVersion: 1, featureId: 'FEAT-order', title: '注文', tailoring: 'light-brief',
    watchPaths: ['src/**'],
    requirements: [{ id: 'REQ-order', summary: '注文する', risk: { impact: 1, probability: 2 } }],
  }));
  await writeFile(join(cwd, 'qa/generated/proofs/order.proof.json'), '{}');
  await mkdir(join(cwd, 'src'));
  await writeFile(join(cwd, 'src/order.ts'), 'order()\n');
  execFileSync('git', ['add', 'src/order.ts'], options);
  const args = ['review', 'FEAT-order', '--gate', 'gate1+2'];
  const cold = await snapshot(cwd);
  expect(cold[join('.git', 'index')].bytes).toBeTruthy();
  expect(Object.keys(cold).some(path => path.startsWith(join('.git', 'objects')) && cold[path].bytes)).toBe(true);
  expect(await readdir(cwd)).not.toContain('.veridia');
  const first = run(...args, '--json');
  expect([first.status, first.stderr]).toEqual([0, '']);
  const { data } = parseLine(first.stdout);
  expect(data).toMatchObject({
    gate: 'gate1+2', reviewHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    watch: {
      ok: true, matches: ['src/order.ts'],
      baseline: { method: 'git', previousPaths: [], currentPaths: ['src/**'], digest: expect.stringMatching(/^[a-f0-9]{64}$/) },
    },
  });
  const text = run(...args);
  expect([text.status, text.stderr]).toEqual([0, '']);
  expect(text.stdout).toContain('コードの比較　Git 保存形式');
  expect(text.stdout).toContain(data.reviewHash);
  expect(await snapshot(cwd)).toStrictEqual(cold);

  expect(run('status').status).toBe(0);
  expect((await readdir(join(cwd, '.veridia'))).sort()).toEqual(['index.lock', 'index.sqlite']);
  await writeFile(join(cwd, 'qa/questions/Q-order.yaml'), JSON.stringify({
    schemaVersion: 1, id: 'Q-order', feature: 'FEAT-order', scope: 'design',
    source: 'undefined_spec', question: '注文の上限は何件か', status: 'open',
  }));
  const stale = await snapshot(cwd);
  const refused = run(...args, '--json');
  expect([refused.status, refused.stderr]).toEqual([1, '']);
  const report = parseLine(refused.stdout);
  expect(report).toMatchObject({
    ok: false, command: 'review', data: { issues: [{ code: 'open_question', id: 'Q-order' }], watch: data.watch },
  });
  expect(report.data).not.toHaveProperty('reviewHash');
  expect(await snapshot(cwd)).toStrictEqual(stale);
});

test('bundled commands read without syncing and write only to declared directories', async () => {
  const outfile = join(await emptyWorkspace(), 'commands.mjs');
  try {
    await esbuild({
      ...CLI_BUILD_OPTIONS,
      entryPoints: [fileURLToPath(new URL('./run-with-access.ts', import.meta.url))],
      outfile,
    });
  } finally {
    await stopEsbuild();
  }

  const cwd = await emptyWorkspace();
  const run = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [outfile, ...args, '--json'], {
      cwd, env, encoding: 'utf8',
    });
    expect(stderr).toBe('');
    return { status, report: parseLine(stdout) };
  };
  expect(start(cwd, 'init').status).toBe(0);
  const feature = join(cwd, 'qa/features/banner.yaml');
  const prefix = 'schemaVersion: 1\nfeatureId: FEAT-banner\ntitle: ';
  const proof = 'qa/generated/proofs/banner.proof.json';
  await writeFile(join(cwd, proof), '{}');
  await writeFile(feature, prefix + 'old\n');
  const cold = await snapshot(cwd);
  expect(run('inspect')).toEqual({
    status: 0,
    report: { ok: true, command: 'inspect', data: { canWrite: false, titles: ['old'] } },
  });
  expect(await snapshot(cwd)).toEqual(cold);

  expect(start(cwd, 'status').status).toBe(0);
  expect((await readdir(join(cwd, '.veridia'))).sort()).toEqual(['index.lock', 'index.sqlite']);
  await writeFile(feature, prefix + 'new\n');
  const stale = await snapshot(cwd);
  expect(run('inspect')).toEqual({
    status: 0,
    report: { ok: true, command: 'inspect', data: { canWrite: false, titles: ['new'] } },
  });
  expect(await snapshot(cwd)).toEqual(stale);

  expect(run('write', proof)).toEqual({
    status: 3,
    report: {
      ok: false, command: 'write',
      error: {
        code: 'INTERNAL', details: {},
        message: `${proof} は、このコマンドが書いてよい場所ではありません。`,
      },
    },
  });
  expect(await snapshot(cwd)).toEqual(stale);
  const expectWrite = async (path: string) => {
    expect(run('write', path)).toEqual({
      status: 0, report: { ok: true, command: 'write', data: { written: [path] } },
    });
    expect(await readFile(join(cwd, path), 'utf8')).toBe('updated');
  };
  await expectWrite('qa/generated/briefs/banner.brief.md');
  await expectWrite('qa/generated/specs/banner.scenarios.md');
});

test.each(['check', 'status'])('the bundle creates and refreshes the index with %s', async (first) => {
  const cwd = await emptyWorkspace();
  expect(start(cwd, 'init').status).toBe(0);
  const path = 'qa/features/banner.yaml';
  const { DatabaseSync } = await import('node:sqlite');
  const second = first === 'check' ? 'status' : 'check';
  for (const [command, title] of [[first, 'old'], [second, 'new']] as const) {
    const feature = `schemaVersion: 1\nfeatureId: FEAT-banner\ntitle: ${title}\n`;
    await writeFile(join(cwd, path), feature);
    const args = command === 'check' ? ['--scope', 'FEAT-banner'] : [];
    const { status, stdout, stderr } = start(cwd, command, ...args, '--json');
    expect({ status, stderr }).toEqual({ status: command === 'check' ? 1 : 0, stderr: '' });
    expect(parseLine(stdout)).toMatchObject({
      ok: command === 'status',
      command,
      data: command === 'check' ? { scope: 'FEAT-banner' } : { features: [{ title }] },
    });
    const db = new DatabaseSync(join(cwd, '.veridia/index.sqlite'), { readOnly: true });
    try {
      expect(db.prepare('SELECT sha256 FROM files WHERE path=?').get(path)).toEqual({
        sha256: createHash('sha256').update(feature).digest('hex'),
      });
    } finally {
      db.close();
    }
  }
});

test('the bundle suppresses only the SQLite warning while creating an index', async () => {
  const cwd = await emptyWorkspace();
  await mkdir(join(cwd, 'qa'));
  const bundleUrl = new URL('../dist/veridia.mjs', import.meta.url).href;
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `process.argv = [process.execPath, 'veridia', 'status', '--json'];
       await import(${JSON.stringify(bundleUrl)});
       process.emitWarning('another experimental feature', 'ExperimentalWarning');`,
    ],
    { cwd, env, encoding: 'utf8' },
  );
  expect(result.status).toBe(0);
  expect(parseLine(result.stdout)).toEqual({
    ok: true,
    command: 'status',
    data: {
      project: 'missing',
      features: [],
      diagnosticsCount: 1,
      unparsedFiles: 0,
      risks: { High: 0, Medium: 0, Low: 0 },
      openQuestions: 0,
      warnings: [],
    },
  });
  expect((await readFile(join(cwd, '.veridia/index.sqlite'))).subarray(0, 16)).toEqual(
    Buffer.from('SQLite format 3\0'),
  );
  expect(result.stderr.match(/ExperimentalWarning: .+/g)).toEqual([
    'ExperimentalWarning: another experimental feature',
  ]);
});

test('the bundle reports a locked index as a failure and releases its handles', async () => {
  const cwd = await emptyWorkspace();
  try {
    expect(start(cwd, 'init').status).toBe(0);
    expect(start(cwd, 'status').status).toBe(0);
    const project = join(cwd, 'qa/project.yaml');
    const initialProject = await readFile(project);
    const cache = join(cwd, '.veridia/index.sqlite');
    const { DatabaseSync } = await import('node:sqlite');
    const lock = new DatabaseSync(cache);
    try {
      lock.exec('BEGIN EXCLUSIVE');
      const result = start(cwd, 'check', '--json');
      expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 3, stderr: '' });
      expect(parseLine(result.stdout)).toMatchObject({
        ok: false,
        command: 'check',
        error: { code: 'SQLITE_LOCK_CONFLICT' },
      });
    } finally {
      lock.close();
    }
    expect(await readFile(project)).toEqual(initialProject);
    await rename(cache, join(cwd, '.veridia/moved.sqlite'));
  } finally {
    await rm(cwd, { recursive: true });
  }
});

test('parallel check and status processes recover a corrupt index', async () => {
  const cwd = await emptyWorkspace();
  try {
    expect(start(cwd, 'init').status).toBe(0);
    const project = [
      'schemaVersion: 1',
      'valueProfile:',
      '  impact: { 1: one, 2: two, 3: three, 4: four, 5: five }',
      'allowedEnvironments: []',
      'commonAssumptions: []',
      'exitCriteria: []',
      '',
    ].join('\n');
    await writeFile(join(cwd, 'qa/project.yaml'), project);
    const proof = join(cwd, 'qa/generated/proofs/proof.json');
    await writeFile(proof, '{"proof":true}\n');
    const commands = ['check', 'status'];
    const before = commands.map((command) => {
      const { status, stdout, stderr } = start(cwd, command, '--json');
      expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
      return parseLine(stdout);
    });

    const cache = join(cwd, '.veridia/index.sqlite');
    await writeFile(cache, 'corrupt cache');
    const outputs = await Promise.all(commands.map(async (command) => {
      const { stdout, stderr } = await execFileAsync(process.execPath, [bundle, command, '--json'], {
        cwd, env, encoding: 'utf8',
      });
      expect(stderr).toBe('');
      return parseLine(stdout);
    }));

    expect(outputs).toEqual(before);
    expect((await readFile(cache)).subarray(0, 16)).toEqual(Buffer.from('SQLite format 3\0'));
    expect(await readFile(join(cwd, 'qa/project.yaml'), 'utf8')).toBe(project);
    expect(await readFile(proof, 'utf8')).toBe('{"proof":true}\n');
  } finally {
    await rm(cwd, { recursive: true });
  }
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
      scope: null,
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
      warnings: [],
    },
  };
  expect(parseLine(passed.stdout)).toEqual(expectedValidOutput);
  expect((await readFile(join(validCwd, '.veridia/index.sqlite'))).subarray(0, 16)).toEqual(
    Buffer.from('SQLite format 3\0'),
  );

  const scoped = start(validCwd, '--scope=FEAT-light-banner', 'check', '--json');
  expect({ status: scoped.status, stderr: scoped.stderr }).toEqual({ status: 0, stderr: '' });
  expect(parseLine(scoped.stdout)).toEqual({
    ...expectedValidOutput,
    data: { ...expectedValidOutput.data, scope: 'FEAT-light-banner' },
  });

  const status = start(validCwd, 'status', '--json');
  expect({ status: status.status, stderr: status.stderr }).toEqual({ status: 0, stderr: '' });
  expect(parseLine(status.stdout)).toMatchObject({
    ok: true,
    command: 'status',
    data: { project: 'valid', features: [{ featureId: 'FEAT-light-banner' }], warnings: [] },
  });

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
      scope: null,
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
      warnings: [],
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

test.each(['native', 'wasm'])('the built CLI verifies real %s Z3 without installation', async (kind) => {
  const cwd = kind === 'native' ? await emptyWorkspace() : fileURLToPath(new URL('../../../', import.meta.url));
  const result = spawnSync(process.execPath, [bundle, 'setup-solver', '--json'], {
    cwd, encoding: 'utf8', timeout: 25_000,
    env: { SystemRoot, PATH: kind === 'native' ? PATH : '', TMPDIR: await emptyWorkspace(),
      VERIDIA_SOLVER_TIMEOUT_MS: '20000', VERIDIA_SOLVER_INSTALL: '0' },
  });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(parseLine(result.stdout)).toMatchObject({
    ok: true, command: 'setup-solver', data: {
      status: 'ready', solver: { kind, version: expect.stringMatching(/^\d+\./) },
      smoke: { passed: true }, cache: { action: 'not_needed' },
    },
  });
});
