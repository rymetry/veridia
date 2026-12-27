# Issue #5 設計: 共通部分（案A・案B の両方が使う）

対象は Issue #5「モノレポ基盤・アトミック ArtifactStore・veridia init 骨格」。仕様の正本は Issue #5 と Spec #4。
案A と案B が違うのは、`packages/core` の書き込みの形だけである。それ以外はここで決める。

## 1. 守る範囲と守らない範囲

| 守る | 守らない |
|---|---|
| 書き込み中の例外、プロセスの強制終了でも、各ファイルは旧内容か新内容のどちらかになる | 複数ファイルをまとめて1つの原子操作にすること（OS にその手段がない） |
| うっかり書いた境界違反（人・AI エージェント） | 検査を欺くために書かれたコード（文字列を組み立てて読み込むなど） |
| ワークスペースの外を指すリンクへの書き込みの拒否 | 検査と書き込みの間にリンクを差し替える攻撃者（Node にはディレクトリ相対の open がない） |
| 初期化の途中で失敗しても、再実行で完了できること | 停電直後にどちらの内容が残るかの保証（壊れた内容にはならない） |

## 2. パッケージと依存境界

- `packages/{schema,formal,core,cli}`。`exports` は `./src/index.ts` を直接指す。配布するのは CLI のバンドルだけなので、内部パッケージのビルドは作らない。変異テストの変異がパッケージをまたいで効くのも、この形だからである。
- TypeScript は 6.0 系に固定する。最新の 7.1 には typescript-eslint 8.77（対応は 6.1 未満）が対応していない。
- **許可表は1か所**（`.dependency-cruiser.mjs`）。「誰がどのパッケージと Node 標準モジュールを読み込めるか」を書き、**載っていないものをすべて拒否する**。1回目の実装は危険な書き方を列挙して、毎回別の抜けが見つかった。

| パッケージ | 読み込めるパッケージ | 読み込める Node 標準モジュール |
|---|---|---|
| schema | なし | なし |
| formal | schema | なし（#8 で `node:child_process` を足す） |
| core | schema, formal | `node:fs/promises`, `node:path`, `node:crypto` |
| cli | schema, formal, core | `node:util`, `node:stream` |

- 許可表の検査で見えない残りは ESLint で閉じる: `process`・`globalThis`・`console`・`require` の使用（`cli/src/bin.ts` だけ例外）、変数を使った `import()`、`eval` 系、`Date.now()`、`.agents`・`.claude`・`.codex` を含む文字列。
- 境界テストは、違反コードを置いた一時ディレクトリに対して実際の設定で検査を走らせ、拒否されることを確かめる。`package.json` の `dependencies` も同じ許可表と突き合わせる。

試作での確認結果（16 通りの違反を schema に置いた）: 型だけの import、相対パス、`export *`、三重スラッシュ参照、`createRequire`、`Worker`、`fork`、`.agents` の JSON 読み込みなど 14 通りは許可表が拒否した。残り 2 通り（変数の `import()`、`process.getBuiltinModule`）は ESLint が受け持つ。

## 3. CLI

```ts
runCli(argv: readonly string[], context: CliContext): Promise<number>
interface CliContext { cwd; now: () => Date; env; stdin; stdout; stderr }
type Command = (context: CliContext) => Promise<{exitCode: 0 | 1; data: object; text: string}>
```

- `bin.ts` は `await main(process)` の1行。`main` が `process` を `CliContext` に写し、`process.exitCode` に代入する。`process` に触るのは `bin.ts` だけ。
- 引数の解析は標準の `node:util` の `parseArgs`。
- 各コマンドは結果を返すだけで、出力は `runCli` が1か所で行う。モジュール直下に書き換わる状態を置かない。

| 終了コード | 意味 | `--json` の標準出力 |
|---|---|---|
| 0 | 成功 | `{"ok":true,"command","data"}` |
| 1 | 実行できたが判定が否（#6 以降の `check` など） | `{"ok":false,"command","data"}` |
| 2 | 使い方の誤り | `{"ok":false,"command":null,"error":{"code","message","details"}}` |
| 3 | 実行できなかった（書き込み失敗、衝突、想定外の例外） | 同上（`command` は名前） |

`--json` のときは、使い方の誤りも含めて標準出力に JSON を1つだけ出す。付けないときのエラーは標準エラーに出す。

## 4. `init` が作るもの

- ディレクトリ: `qa/{features,exploratory,questions,defects,incompleteness,decisions}`、`qa/generated/{proofs,briefs,specs}`。空ディレクトリは Git に残らないので、**「ないディレクトリは空とみなす」を読み取り側の契約にする**。`.gitkeep` は置かない。`qa/runs` は Phase 2 のもので作らない。
- `qa/project.yaml`: `schemaVersion: 1` だけ。すでにあれば中身を見ずに残す。
- `.gitattributes` に `/qa/generated/** linguist-generated=true`、`.gitignore` に `/.veridia/*`。

Git 設定の変え方は次のとおり。

- **先頭に足す**。Git は後に書かれた指定を優先するので、利用者の既存の指定は1つも効果が変わらない。末尾に足すと利用者の例外を打ち消す（試作で確認）。
- **`/.veridia/` ではなく `/.veridia/*`**。ディレクトリ自体を無視すると、利用者が中のファイルを例外にできない（試作で確認）。
- 既存の内容はバイト列のまま扱い、書き換えない。BOM があればその直後に足す（前に足すと利用者の1行目が効かなくなる。試作で確認）。改行は1行目に合わせる。
- 同じ行がすでにあれば何もしない。これで再実行しても変わらない。
- `.gitignore` などがリンクのときは拒否する。Git はリンクの `.gitignore` を読まないので、書いても効かない（試作で確認）。

## 5. ビルドとテスト

- `build.mjs`: esbuild で `packages/cli/dist/veridia.mjs` を作り、600,000 バイト以上なら失敗する。試作は約 10KB。
- テストは Vitest。セットアップで一時ディレクトリへ移動してから動かす。変異したコードが壊れたパスへ書いても、リポジトリを汚さない。
- 障害注入は `FileOps`（ファイル操作の差し替え口）で行う。一時ファイルの書き込み途中の失敗、リネーム直前の失敗、リネーム直前の強制終了（子プロセスを SIGKILL）を確かめる。

## 6. CI

| ジョブ | 実行環境 | 内容 |
|---|---|---|
| `safety` | Ubuntu | 既存の開発安全検査 4 種 |
| `test` | Ubuntu・Windows × Node 22.13.0・24 | ビルド、サイズ、単体・結合・別プロセス起動 |
| `static` | Ubuntu・Windows × Node 24 | 型検査、ESLint、許可表 |
| `mutation` | Ubuntu・Windows × Node 24 | 差分変異テストと報告の検査 |
| `check` | Ubuntu | `needs` に上の 4 つ、`if: always()`。4 つすべての結果が `success` のときだけ成功 |

- 手順ごとの `if` は使わず、ジョブを分ける。条件の書き誤りで黙って飛ばされることがない。
- 変異テストの起点は `HEAD^1`、取得の深さは 2。PR のマージコミットでも `main` への push でも、第1親が変更前の `main` になる。
- 報告の検査も許可表の考え方にする。`--reporter agent` の `counts` に **`Killed`・`CompileError`・`Ignored` 以外の状態が1つでもあれば失敗**。これで `Survived`（子プロセス由来を含む）、`NoCoverage`、`Pending`、`Timeout`、`RuntimeError` がすべて止まる。等価な変異は理由つきの `mutator accept` か無効化コメントで `Ignored` にする。
- 差分に変異が0件のときは「対象なし」と表示して通す。ただし、プロジェクト全体の変異の一覧も0件なら、設定の誤りとして失敗にする。

Node 22.13.0 の実物で、`pnpm install --frozen-lockfile` と Vitest が通ることは確認した。Windows は未確認で、PR の CI で初めて動く。
