# veridia

**統合ソフトウェア品質管理 × ニューロシンボリック価値判断基盤**

`veridia` は、AI 時代のソフトウェア開発における2大品質リスクである **「AI 同士の共倒れ（仕様の読み違い共有・循環オラクル汚染）」** と **「テストケース肥大化による人間レビューの形骸化・仕様風化」** を同時に解決するための品質管理・価値判断基盤です。

> [!NOTE]
> **現在のフェーズ**: Phase 0 です。TypeScript モノレポ（`packages/` の schema・formal・core・cli）と、`veridia init`・`veridia check`・`veridia status`・`veridia review`・`veridia setup-solver` を実装しています。Z3 による形式検算・決裁・ブリーフ出力などのコマンドと、`core-assets/`・`plugins/` は未実装です（ロードマップは[マスター計画書](docs/plans/2026-12-27-veridia-architecture-and-plan.md)を参照）。

## ビジョンと設計の柱

- **判断に集中できる仕様管理**　価値とリスク、要求と出典、設計、質問と回答、残るリスクの受容、決裁を正本（Tier 1）として保守します。形式モデルでは Anchor 2〜3点・MR 3〜5本を目安にし、各1件以上で上限は設けません。目安を下回る場合はレビューで根拠を確認します。詳細なシナリオは正本から導出します。
- **循環オラクル防止と中立事実観察**: 既存実装の挙動を無批判に正解化することを禁じ、中立観察ロール（`observe-behavior`）と独立コンテキストの敵対的チェッカー（Maker-Checker 分離）で仕様の隙間や基準の妥当性を検証します。
- **4ゲート × Assurance 2.0**: ISO/IEC/IEEE 29119-2、ISTQB、Staats オラクル理論、Assurance 2.0（Defeater 反証・不完全さの自覚的受容と再評価期限 `revisitAt`）、直交欠陥分類（ODC）に基づき、**Gate 1（計画・Tailoring）→ Gate 2（仕様・オラクル妥当性）→ Gate 3（異常時のみの動的制御）→ Gate 4（完了・不完全さ受容・ODC 評価）** で品質プロセスを統括します。
- **MCP 不使用の「単一高速 CLI ＋ Thin Plugins ＋ `veridia ui`」**: ローカル `stdio` MCP サーバーや暗黙の常駐デーモンを排し、人間・AI エージェント（Claude Code / OpenAI Codex / Google Antigravity）・Git Hook・CI・ローカル Web UI の全員が同一の単一 CLI / コアエンジン（現行ビルドで未圧縮の CLI コア JS 本体のみ 1,000,000 bytes 未満を強制、Z3 短命隔離サブプロセス）を呼び出します。
- **チーム運用と4層風化防止**: 機能単位の凝集ファイル＋運用イベント単位の個別ファイル分割、`CODEOWNERS` による決裁統制に加え、`watchPaths` ドリフト検査と Waiver 期限検査をエージェント Hook・ローカル `pre-push`・`veridia ui` / `status`・リモート CI の4層で実行します。

## 上流・中流・下流の3層補完構造

`veridia` はコード内部の PBT/MBT ランタイムやコード変異テストエンジンを自作せず、既存の優れた開発層ツールと役割を明確に分担します。中流への引き渡しは一方通行の Shift-Left ブリーフとし、開発コードのテストファイルと QA 基盤の二重管理・逆結合を作りません。

| 層 | 担当主体 | 主な責務 | 主な成果物・ツール |
|---|---|---|---|
| **① 上流** | `veridia` Core（言語非依存） | 要求・仕様整理、中立事実観察（`observe-behavior`）、リスク評価・Tailoring（Gate 1）、対象別の検算・代替検証、`review` による根拠確認と Defeater の裁定（Gate 2）、Shift-Left 引き渡し | Tier 1 機能定義（Anchor / MR / Defeater）、Z3 証明・境界ペア、Shift-Left 開発ブリーフ |
| **② 中流** | 開発リポジトリ / PR CI | 実装コード内部の単体・結合テスト、PBT / Stateful MBT、コード変異テスト実行 | TypeScript: `@tanstack/oracles`（`oracleProperty` / `oracle-gaps`）・`Vitest + fast-check`・`@mizchi/mutator` / 他言語: `Hypothesis`・`proptest`・`rapid` 等 |
| **③ 下流** | `veridia` Core（実環境ブラックボックス直轄） | 実環境ブラックボックス自動検証、SBTM 探索的テスト、異常時制御（Gate 3）、完了判定・不完全さ受容（`revisitAt`）・証跡封印・ODC 評価（Gate 4）、本番流出還流 | API 契約（`Vitest` JSON）・Web（`Playwright` JSON）・Mobile/変動 UI（`e2e.com --strict-cache`）、SBTM 記録、封印ラン（`qa/runs/RUN-*/`） |

```mermaid
flowchart TB
    subgraph UP["① 上流: 仕様・リスク・形式検算レイヤ (veridia Core / 言語非依存)"]
        REQ["要求・仕様整理 / 中立事実観察 (observe-behavior)"]
        G1["Gate 1: 価値プロファイル・リスク評価・Tailoring・EXIT基準"]
        Z3["宣言的 AST と Z3 による対象別検算・境界導出"]
        G2["Gate 2: review で根拠確認・必要な独立監査・反証裁定"]
        REQ --> G1
        G1 -->|形式対象| Z3 --> G2
        G1 -->|非形式対象の配分・代替検証| G2
    end

    subgraph MID["② 中流: コード実装・内部ロジック検証レイヤ (開発リポジトリ / PR CI)"]
        BRIEF["Shift-Left 開発ブリーフ (一方通行の引き渡し・二重管理なし)"]
        DEVTEST["開発コード層テスト (@tanstack/oracles / Hypothesis / 単体・結合・変異テスト)"]
        BRIEF --> DEVTEST
    end

    subgraph DOWN["③ 下流: システム検証・探索・出荷決裁レイヤ (veridia Core / ブラックボックス)"]
        BB["ブラックボックス自動検証 (Vitest契約 / Playwright / e2e.com --strict-cache)"]
        SBTM["定性・探索的テスト (SBTM チャーター / PROOF / ISO 25010 NFR)"]
        G3["Gate 3: モニタリング & 動的制御 (異常トリガー発火時のみ)"]
        G4["Gate 4: 完了判定・不完全さ受容/Waiver (revisitAt)・証跡封印・ODC評価"]
        ESC["Shift-Right 本番/後工程流出還流 (record-escape)"]
        BB --> G3
        SBTM --> G3
        G3 --> G4 --> ESC
    end

    G2 -->|"Track 1: 実装指針・境界シード出力"| BRIEF
    G2 -->|"Track 2: システム検証テストウェア導出"| BB
    G2 -->|"Track 2: 探索チャーター導出"| SBTM
    ESC -.->|"流出分析・根拠の更新と再承認"| G1
```

## ドキュメント一覧

| ドキュメント | 内容 |
|---|---|
| [マスター計画書](docs/plans/2026-12-27-veridia-architecture-and-plan.md) | 最終方針・全体アーキテクチャ・宣言的 Z3 スキーマ・7スキル・4ロール構成・段階的実装ロードマップ（正本） |
| [アーキテクチャ概要](docs/architecture/overview.md) | 3層責務境界・リポジトリ資産境界・パッケージ依存方向・ランタイム設計方針・Non-Goals・禁止ルール |
| [ドメイン用語集](GLOSSARY.md) | Tier 1/2、4ゲート、Anchor/MR、Defeater、CanonicalResult 等の正式用語定義 |
| [コントリビューションガイド](CONTRIBUTING.md) | ブランチ運用・Conventional Commits・Pull Request 方針 |
| [AGENTS.md](AGENTS.md) | 人と AI エージェント共通の開発ルール・検証コマンド・リポジトリ構成 |

## 開発環境と安全基盤の検証手順

### 前提環境

- Node.js 24.24.0 以上の 24 系（開発・CI 標準。CI のテストは 24・26 の各系列で検証し、CLI 自体は Node.js `^24.24.0 || >=26.0.0` で動く）
- `pnpm@12.31.0`（`package.json` の `packageManager` で固定）
- 実ソルバテストには `PATH` 上に固定版（5.5.0）のネイティブ Z3 が必要です。Linux x64、Windows x64、macOS arm64 では `node tooling/install-z3.mjs` で公式配布物の SHA-256 を確認して一時ディレクトリに展開できます。表示されたディレクトリを `PATH` の先頭に追加してください。
- WASM の配布物を検証するテストは初回に npm レジストリからアーカイブを取得し、ロックファイルの SHA-512 と照合します。再実行時は `node_modules/.cache/solver-archives/` の検証済みファイルを使います。

### セットアップと検証コマンド

依存パッケージをインストールしたうえで、パッケージの検証と、開発安全基盤（hook・スキル同期・セットアップスクリプト）の検証を実行します。

```bash
pnpm install
pnpm build
pnpm test
pnpm typecheck
pnpm lint
bash .agents/hooks/self-test.sh
bash .github/scripts/sync-skills.sh --check
bash .github/scripts/test-pre-push.sh
bash .github/scripts/test-setup-repo.sh
bash .github/scripts/install-pre-push.sh --check
```

| コマンド | 内容 |
|---|---|
| `pnpm install` | 開発依存パッケージ（`@mizchi/mutator` 等）をインストールする |
| `pnpm build` | CLI を `packages/cli/dist/veridia.mjs` にまとめ、未圧縮で 1,000,000 bytes 以上なら失敗する |
| `pnpm test` | 単体・結合テストと、ビルド済み CLI の起動テストを実行する（先に `pnpm build` が必要） |
| `pnpm typecheck` | 型検査を実行する |
| `pnpm lint` | ESLint と、パッケージ間の依存の許可表（`tooling/package-rules.mjs`）による検査を実行する |
| `bash .agents/hooks/self-test.sh` | エージェント hook の動作・設定と自前スキル参照を自己検査する |
| `bash .github/scripts/sync-skills.sh --check` | `.agents/skills/` の写しとインストール済みパッケージ同梱スキルの一致を検査する |
| `bash .github/scripts/test-pre-push.sh` | 一時リポジトリで `pre-push` の導入と `main` 保護の挙動を検査する |
| `bash .github/scripts/test-setup-repo.sh` | 一時リポジトリで初期セットアップスクリプトの挙動を検査する |
| `bash .github/scripts/install-pre-push.sh --check` | 現在の clone で `pre-push` hook が有効になっているか確認する（未導入時は `--check` なしで実行） |

### 変異テスト

判定条件や例外処理を変更したとき、テストを削除したときは、差分の変異テストを推奨します。Node.js 24 で `pnpm build` を実行してから、次のコマンドを使います。PR 作成前の必須検証には含めず、CI でも実行しません。対象 Issue の受入条件に指定がある場合は、ローカルで差分変異テストを実行し、結果を PR に記録します。

| コマンド | 調べる範囲 |
|---|---|
| `pnpm mutation:diff` | `origin/main` と現在のブランチの共通祖先からの変更。未コミットの変更も含む |
| `pnpm mutation:diff HEAD` | 未コミットの変更のみ。`HEAD` の代わりに別のブランチ名やコミットも指定できる |
| `pnpm mutation` | 全体 |

比較先には、手元で単一のコミットに解決できる参照を使います。既定の `origin/main` が手元にない場合や、存在しない参照、`HEAD..HEAD` のような範囲を指定した場合は、mutator を起動する前に失敗します。

差分実行でも、事前に `packages/` 配下の全テストのカバレッジを収集します。手元の前回の結果から、ある変異を検出していたテストがすべて削除・改名されたと分かる場合は、差分外でもその変異を調べ直し、合否に含めます。差分と再検査がともに 0 件なら成功します。全体実行では 0 件は失敗です。

どちらの実行でも、時間切れや例外だけで止まった変異は、ほかのテストで検出できるかを確かめ直します。その後も検出漏れ（`Survived`・`NoCoverage`）、時間切れ、組み込みの例外だけによる検出、検出理由の記録漏れ、理由のない除外が 1 件でもあれば、終了コードは非 0 になります。

### Z3 の動作を確認する

信頼できるワークスペースで次のコマンドを実行します。

```bash
node packages/cli/dist/veridia.mjs setup-solver --json
```

`PATH` 上の Z3、ワークスペースの `z3-solver`、ユーザーキャッシュの順に探し、最初の候補でモデル値とクエリ間の分離を検査します。`PATH` 上の Z3 とワークスペースの `z3-solver` は固定版（5.5.0）と同じ版のときだけ使い、違う版なら使わなかった理由を示して次の候補へ進みます。`VERIDIA_Z3_PATH` に実行ファイルの絶対パスを指定すると、版を問わず、そのファイルだけを使います。検査時間の上限は、Z3 の起動1回につき既定で 10 秒です。`VERIDIA_SOLVER_TIMEOUT_MS` でミリ秒単位に変更できます。

候補がない場合は、固定版の WASM と依存パッケージを npm から取得し、既定ではホーム直下の `.veridia/solver/generations/` に保存します。`VERIDIA_CACHE_DIR` で `.veridia` に代わる絶対パスを指定できます。自動導入を止めるには `VERIDIA_SOLVER_INSTALL=0` を設定します。

終了コードは検査成功が `0`、未検出や検算異常が `1`、使い方の誤りが `2`、設定不正や導入失敗が `3` です。`ready` はソルバの疎通とスモーク検算の成功を示します。

### `veridia init` を試す

ビルドした CLI を、初期化したいワークスペースで実行します。既存の設定は残し、足りないものだけを足します。

```bash
node <このリポジトリ>/packages/cli/dist/veridia.mjs init [--json]
```

- `qa/` の標準ディレクトリと `qa/project.yaml` を作り、`.gitignore`・`.gitattributes`・`qa/.gitattributes` に必要な行を足します。
- 既存の Git の指定が設定を打ち消しているときは、その指定を残し、警告を出します。終了コードは 0 です。ワークスペースより上のディレクトリにある指定は、次のように扱います。
  - `.veridia/` と一時ファイルを Git から外す行は、上の `.gitignore` が載せる指定（`!`）をしていても足します。作り直せるファイルで、Git には載せないと決めているためです。すでに Git に記録されているときは警告を出すので、`git rm -r --cached .veridia` で記録から外してください。上のディレクトリの名前を変えていて見つからないときは、リポジトリの最上位で、`git --literal-pathspecs rm -r --cached App/.veridia` のように、記録された名前を指定します。
  - 改行と折りたたみの行は、上の `.gitattributes` に反対の指定があれば足しません。リポジトリの最上位でなければ、自分の `.gitattributes` に生成物を折りたたまない指定が一部でもあるときも、折りたたみの行を足しません。
- 打ち消しを確かめるのは、`qa/questions/Q-000000.yaml` のような代表的なパスだけです。特定のファイルだけを名指しした指定、サブモジュールの中、`init` の後に変えた設定には気づきません。
- 次のときは、記録された内容を失わないように、何も書かずに止まります。表示された方法で直してから、もう一度実行してください。
  - `qa/project.yaml` など `init` が作るものが、Git に記録されているのに手元にない（sparse checkout で展開していないときや、消したまま記録していないとき）。
  - 変えるファイルに `skip-worktree` か `assume-unchanged` が付いていて、変更が Git から見えない。
  - `.git` があるのに、Git に問い合わせられない（Git を起動できないとき、所有者が違うとき、設定が壊れているときなど）。`.git` は、上のディレクトリにあるものも、`GIT_CEILING_DIRECTORIES` などで Git が探さない場所にあるものも含みます。
- macOS や Windows で、`QA/` のように標準の名前と大文字・小文字だけが違うものがあるときも、何も書かずに止まります。標準の名前に変えてから、もう一度実行してください。Git に記録されているものは、`git mv QA qa-old` の後に `git mv qa-old qa` のように、`git mv` で別の名前を挟んで変えます。ふつうに名前を変えただけでは、Git の記録は前の名前のままです。手元にないときは、先に `git restore` か `git sparse-checkout add` で戻してください。
- Git のリポジトリの外では、`qa/.gitattributes` を作らずに警告します。`git init` の後に、もう一度実行してください。
- `qa/.gitattributes` がないまま `qa/` を記録したリポジトリを、`core.autocrlf=true` などで改行を変換して clone していると、`init` の後に、編集していないファイルも変更ありと表示されます。`git restore qa` で、記録どおりの改行に戻ります。未コミットの編集も消えるので、先に退避してください。
- 終了コードは、0 が成功、1 が判定の否、2 が使い方の誤り、3 が実行できなかったことを表します。

### 仕様の整合性とプロジェクトの状態を確認する

```bash
node <このリポジトリ>/packages/cli/dist/veridia.mjs check [--scope <featureId>] [--json]
node <このリポジトリ>/packages/cli/dist/veridia.mjs status [--json]
```

- `check` は Tier 1 の形式・重複・参照を検査します。`--scope FEAT-billing` のように指定すると、その機能への不正な参照や、所属を特定できないファイルの診断も残します。診断があれば終了コードは 1 です。
- `status` は機能別のリスク水準、未回答の質問、決裁の記録件数を表示します。承認記録があっても有効性は未検証（`unverified`）です。照会に成功すると、診断があっても終了コードは 0 です。
- 両コマンドは `proposed`・`approved` の不完全さ台帳で `revisitAt` に達した項目を警告します。日付だけなら UTC の当日 0 時が期限です。警告だけなら終了コードは 0 です。

両コマンドは `qa/` を変更しません。Git が追跡するファイルが `.veridia/` にあると停止します。キャッシュの無視設定を確認できないときは、メモリ上で検査します。

`.veridia/index.sqlite` は再構築用に予約しています。他のデータを保存しないでください。キャッシュがない場合、破損した場合、抽出規則の版が変わった場合は、Tier 1 と既存の Tier 2 から自動で再構築します。別用途と識別できる SQLite DB は保護しますが、ヘッダーが壊れていると置換することがあります。実行中に外部ツールからキャッシュを作成・変更したり、破損した DB を開いたままにしたりすると、その DB も置換されることがあります。

今後、#9 で `status` に承認の有効性と失効理由を追加し、#10 で監視対象の変更と期限を確認する予定です。

`SQLITE_LOCK_CONFLICT`（終了コード 3）が出たら、使用中の処理が終了してから再実行してください。排他用の `.veridia/index.lock` は正常終了後も 0 バイトで残ります。

### 承認前に原文と判断材料を照合する

```bash
node <このリポジトリ>/packages/cli/dist/veridia.mjs review <featureId> --gate <gate1|gate2|gate1+2> [--audit-summary <json-or-file>] [--json]
```

`gate1` は計画、`gate2` は承認済みの計画に基づく設計、`gate1+2` は両方を確認します。通常表示と JSON には同じ判断材料が含まれます。機械向けの状態値には英語の固定コードを使い、通常表示の要約には日本語の説明を添えます。

`--audit-summary` は先頭の空白を除いて `{` から始まる引数をインラインの JSON オブジェクトとして読み、それ以外をファイル名として扱います。たとえば `[]` はファイル名です。`{audit}.json` というファイルは `./{audit}.json` と指定してください。

- 承認できるときは `reviewHash` と終了コード 0 を返します。証明が必要な設計は、証明を接続するまで承認できません。料金の計算過程や原文の未記載点は、未確認のまま表示します。
- 正本を読み取った後に構文・スキーマ・承認条件の問題が見つかると終了コード 1 を返し、理由と読めた回答の現在版 `answerHash` を示します。正本の読み取り中に I/O 障害が起きると終了コード 3 で停止し、`READ_FAILED` と相対パスを返します。このとき JSON は `ok`・`command`・`error` のみを返します。`data` や部分的な回答版は返しません。
- Gate 1 で前回の一括承認を確認する際、入力の変更を確定できれば失効と表示します。一括承認時の機能ファイルは全体の識別値だけが残るため、変更箇所を推測しません。設計を含めた確認が必要な場合は未確認と表示します。
- 未展開、Git の競合、構文・形式の誤り、`schemaVersion` の未対応・欠落、リンクなどで内容が確定しない正本は未読として扱います。Git の追跡状態を確認できない場合も同様で、終了コード 1 と理由を返します。正本には、作成途中でも `schemaVersion: 1` を書いてください。
- 対象に関係し得る未読の正本があれば、承認用ハッシュを発行せず、入力の一致も示しません。前回決裁の有効性を確定できない場合は未確認とし、計画の承認を確認できなければ前提決裁 ID も返しません。読めた内容から確定した失効・差し戻し・決裁競合はそのまま示します。`schemaVersion: 1` で別の機能に属すると確認できた不正な決裁は、対象と ID が重複せず、対象への不正な参照もないときに限り、対象の判定に影響しません。
- `formalModel`・`structuredModel`・インラインの `exploratoryCharters` の数値は安全整数に限ります。小数や安全域外の数値は `check` と設計レビューで該当箇所を示します。設計が不正な場合も計画や回答、期限に加えて、計画と決裁から確定する保証方針の確認事項、Gate 1 の前回判定、過去の計画承認、方針の変化を表示します。設計・証明・監査の要否と Gate 2 の有効性は判定しません。Gate 1 では設計が未完成でも計画を確認できます。

設計を含むときは前回承認と現在の監視範囲を合わせて調べます。初回は Git の `HEAD` にある旧定義を使い、初回コミット前や機能の新設時は旧範囲を空にします。前回の決裁との比較だけに必要な範囲を読めないときは、その比較を判定不能とします。

- Git では作業中の内容を保存形式で照合します。追跡済みファイルは ignore 設定にかかわらず対象に残し、通常の未追跡ファイルも追加として検出します。未追跡かつ Git が無視するファイル・ディレクトリ・リンクは、入れ子やリンク先の検査前に除外します。上位にも Git がないと確認できた場合は、この除外を行わず生バイトを比較します。
- 監視ファイルに適用される `.gitattributes` は、ワークスペースの上位も含めて Git リポジトリのルートまで確認します。追跡中の `.gitattributes` が作業ツリーにない場合（削除・sparse-checkout 除外など）、改名などで作業ツリーと追跡名に異なる属性や変換結果が適用される場合、または `attr.tree` 設定下で複数表記が重なる場合は判定不能です。ワークスペースまたはその上位の名前の大小文字が追跡名と違うときは、`core.worktree` で Git ディレクトリの外側を作業ツリーにしている構成など、作業ツリーの最上位から同じリポジトリを確認できない場合も判定不能です。属性ファイルを作業ツリーに戻す（不要なら追跡から外す）、sparse-checkout で展開する、またはフォルダ名を追跡名に戻すか改名を Git に記録してから再度レビューしてください。
- 正本を読み取るディレクトリかその上位の `qa/` が、サブモジュールや独立した `.git` を持つ別のリポジトリの場合は、展開済みでも承認できません。正本のファイルや、正本を読み取るディレクトリの中にサブモジュールが登録されている場合も、作業ツリーに残っているかによらず同様です。ただし、正本を読み取るディレクトリの直下にある `.` で始まる項目は除きます。正本を同じリポジトリで管理してください。Gate 1 では `qa/exploratory/`、どのゲートでも `qa/defects/` はこの検査の対象外です。
- ルート直下の `qa/` と `.veridia/` はディレクトリの場合だけ監視から除外します。大小文字を区別する環境で別のディレクトリとして存在する `QA/` などは監視できます。
- 同じ実体に Git が区別する複数の名前が重なり、旧名か新名が監視に関係する場合は判定不能です。Git で改名を確定してから再度レビューしてください。新名が無視される場合も、追跡中の旧名は監視に残ります。
- ハードリンクが複数ある場合、Git が元の追跡名と同一視する候補があれば、ほかの名前は別のエントリとして扱います。該当する候補がなければ、Git が無視する未追跡の候補を除きます。旧名か残った候補のいずれかが監視範囲に重なる場合は判定不能です。
- 除外後の監視範囲にサブモジュールや入れ子の `.git` が重なる場合、または必要なファイルを読めない場合は判定不能です。リンクは、パターンに一致せず、かつリンク先が通常ファイルと確認できる場合だけ飛ばします。対象の正本や監視コードに未展開ファイルや未解決の Git 競合があれば承認できません。ワークスペース自身やその祖先のパスに未解決の Git 競合がある場合や、監視範囲に重なるパスで大小文字の表記やファイルとディレクトリの区別が衝突している場合も同様です。
- 外部フィルターや再現できない変換が必要な場合、または Git の照会が標準エラーに警告を出した場合も、識別値の発行を止めます。正本・生成物・SQLite・Git のインデックスやオブジェクトの内容は更新しません。split index では Git 自身が読み取り時に `sharedindex.*` の更新時刻を変更することがあります。

今後追加する `answer` と `decide` では再送に備えて `--operation-id` を用意し、承認時は `--review-hash`、再裁定時は `--expected-answer-hash` に確認した版を指定します。

## main への直接 push を防ぐ

### clone ごとに導入する

初回の `setup-repo.sh` で導入済みなら、確認だけで済みます。別の環境で clone したときや既存のリポジトリに取り込んだときは、ルートで次の両方を実行してください。GitHub の設定は変わりません。

```bash
bash .github/scripts/install-pre-push.sh
bash .github/scripts/install-pre-push.sh --check
```

`pre-push: 有効` と表示されれば、Git が参照する場所に正本と同じ内容の実行可能なファイルがあります。`--check` は確認だけを行います。未導入や競合の場合は理由を表示し、終了コード 1 を返します。

確認の対象は、スクリプトを置いたリポジトリだけです。`有効` の表示に、そのパスも出ます。`GIT_DIR`、`GIT_WORK_TREE`、`GIT_COMMON_DIR` が残るシェルでは、Git が別のリポジトリの hook を使うことがあります。`unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR` を実行してから、`git rev-parse --git-path hooks/pre-push` で参照先を確認してください。

正本は [`.agents/hooks/pre-push`](.agents/hooks/pre-push) です。Git の hooks ディレクトリにコピーするので、正本がない古いブランチや、同じディレクトリを共有する別の worktree でも動きます。ブランチや worktree ごとに `core.hooksPath` を変えている場合は、この限りではありません。それぞれの環境で `git rev-parse --git-path hooks` の出力を確認してください。再実行しても同じコピーがあれば何も変更しません。正本を更新したときはコピーとの差分を確認し、以前のコピーを退避してから再実行してください。

### 改行が CRLF のまま残ったとき

`core.autocrlf=true` で作った以前の clone を更新しても、内容が変わらないスクリプトは CRLF のまま残り、実行できません。新しく clone してください。コミットしていない変更や push していないブランチを移し終えるまで、元の clone は残してください。

1. 元の clone に独自の `pre-push` やローカルの `core.hooksPath` がないか確認します。どちらも自動では引き継がれません。
2. 必要な設定を移し、新しい clone にある LF の正本を導入します。独自の処理があれば、[既存の hook と競合したとき](#既存の-hook-と競合したとき) の手順で正本と統合します。
3. テスト用のリモートで `main` への更新が拒否されることを確認します。独自の拒否条件があれば、該当する push も別に試してください。

### 既存の hook と競合したとき

既存の `pre-push` や `core.hooksPath` は上書きしません。自動で連結すると、先に動く hook が標準入力を読み切り、後続の hook が更新先を確認できないためです。

1. `git config --show-origin --get core.hooksPath` で設定元を確認します。未設定なら `git rev-parse --git-path hooks/pre-push` で配置先を確認します。
2. 配置先をこのリポジトリだけが使い、`pre-push` もなければ、正本を `pre-push` としてコピーし、実行権限を付けます。
3. 既存の `pre-push` がある場合や、配置先を複数のリポジトリで共有する場合は、次の「統合の例」のように、両方の処理に同じ引数と標準入力の全行を渡します。グローバルやシステムの設定で指定した場所は、ほかのリポジトリも使います。正本を直接置くと、それらの push にも制限が及びます。
4. 独自の設定や手動で統合した hook は、`--check` では未導入と表示されます。テスト用のリモートで、既存の処理が動き、対象のリポジトリで `main` への更新が拒否されることを確認してください。共有する場所なら、ほかのリポジトリの push が変わらないことも確認します。

#### 統合の例

husky や lefthook のような hook の管理ツールを使う場合は、下の手順を使わず、ツールの設定から正本を呼び出してください。ツールが hook を作り直すと、保護が外れるためです。導入したあとにツールを足した場合も同じです。

- **husky**：`.husky/pre-push` の先頭に `.agents/hooks/pre-push "$@"` と書きます。標準入力を読む処理がほかにあれば、代わりに、手順 2 の例の 2 行目以降を先頭に書き、`_guard_hook=` の行を `_guard_hook=.agents/hooks/pre-push` に替えます。
- **lefthook**：`scripts` に、正本を呼び出すスクリプトを `use_stdin: true` で登録します。`commands` は、変わるファイルがない push では実行されません。

どちらも、ツールの設定がない古いブランチや、husky を実行していない worktree では動きません。

ツールを使わない場合は、手順 1 を対象の clone ごとに、手順 2 を配置先ごとに 1 回行います。既存の hook の名前と場所は変えません。名前や場所によって動作が変わる hook があるためです。

1. 対象のリポジトリのルートで、正本を `.git` の直下にコピーします。`.git/hooks` は、リンクでほかのリポジトリと共有していることや、存在しないことがあるため使いません。正本は、このコピーがあるリポジトリとその worktree でだけ動きます。正本を更新したときも、clone ごとにコピーし直してください。

   ```bash
   install -m 755 .agents/hooks/pre-push "$(git rev-parse --git-common-dir)/pre-push.project"
   ```

2. 配置先の `pre-push` に、次の処理を足します。

   - **実行権限のある `pre-push` がある場合**：1 行目（`#!`）の直後に、2 行目以降を足します。`sh`、`bash`、`zsh` のスクリプトでなければ、既存の処理の前に同じことを行うよう、その言語で書きます。正本が拒否した push では、既存の処理は動きません。
   - **ない場合**：次の内容で作り、実行権限を付けます。実行権限のない `pre-push` は、Git が使っていないファイルです。権限を付けると中の処理も動き出すため、別の名前で残してから作ります。

   ```sh
   #!/bin/sh
   # 正本が標準入力を読み切るため、保存して、この下の既存の処理にも渡す。
   # 変数はこの下の処理にも見えるため、重ならない名前にする。
   case "${0##*/}" in pre-push*)
     _guard_hook=$(git rev-parse --git-common-dir)/pre-push.project || exit 1
     if [ -e "$_guard_hook" ]; then
       _guard_updates=$(mktemp) && cat >|"$_guard_updates" || exit 1
       "$_guard_hook" "$@" <"$_guard_updates" || { rm -f "$_guard_updates"; exit 1; }
       exec <"$_guard_updates"
       rm -f "$_guard_updates"
     fi ;;
   esac
   ```

### 保護の範囲と緊急対応

人とエージェントのどちらが実行しても、[Git の pre-push](https://git-scm.com/docs/githooks#_pre_push) は送信先ごとに次の判定を行います。

- 送信先の `remote.<name>.mirror` が有効なら、更新行がなくても拒否します。
- 更新先に `refs/heads/main` があれば、通常更新、強制更新、削除を含めてその送信先への push 全体を拒否します。作業ブランチに push して PR を作成してください。ミラー設定が無効または未設定なら、作業ブランチやタグだけの送信は `refs/tags/main` も含めて許可します。

複数のリモートに送信するときは、別のリモートで完了した更新を取り消せません。

従来のコマンド実行前の検査より、次の点で保護範囲が狭くなります。エージェントによる明示的なミラー送信と `git push --no-verify` の使用は原則禁止です。

- 明示的な `git push --mirror` では、リモートにしかない `main` の暗黙の削除を Git が hook に通知しないことがあります。ミラー設定も無効または未設定なら、この削除は検出できません。
- `git push --no-verify` では Git が hook を呼び出さないため、`main` への強制更新も止まりません。`git -c core.hooksPath=<別の場所> push` のように、実行時に参照先を変えた場合も同じです。
- 導入していない clone では、この hook は動きません。clone ごとに導入してください。

ローカルの hook は導入した環境で Git が呼び出した場合にだけ動きます。GitHub のブランチ保護も併用してください。緊急対応時は管理者が GitHub 側の例外を利用できます。管理者が手元で push するときもこの hook は動くため、緊急対応に限り `--no-verify` を付けてください。

## AI エージェント

この節の設定は **`veridia` 自体の開発専用**（配布除外）です。ユーザーへ配布する Thin Plugins の単一ソース（`core-assets/` → `plugins/`）との分離については [アーキテクチャ概要](docs/architecture/overview.md) を参照してください。

ルール・スキル・hook の正本を 1 か所に置き、各エージェントの設定はそれを参照するだけにしています。

| | ルール | スキル | hook |
|---|---|---|---|
| **正本** | `AGENTS.md` | `.agents/skills/` | `.agents/hooks/` |
| **Claude Code** | `CLAUDE.md` が `AGENTS.md` を取り込む | `.claude/skills/` のシンボリックリンク | `.claude/settings.json` |
| **Codex** | `AGENTS.md` を直接読む | `.agents/skills/` を直接読む | `.codex/hooks.json` |
| **Antigravity** | `AGENTS.md` を直接読む | `.agents/skills/` を直接読む | 専用の設定なし |

- Codex の hook は、プロジェクトを信頼し、`/hooks` で各 hook を承認すると有効になります。hook の設定が変わったときは、[承認し直すまで動きません](https://developers.openai.com/codex/hooks#review-and-trust-hooks)。
- Claude Code と Codex は終了時に、セッションの作業フォルダーがあるリポジトリ全体の追跡ファイルとステージを検査します。ワークツリーなら、そのワークツリーが対象です。コンフリクトマーカーが残っている場合と検査に失敗した場合を区別し、再度の終了時は警告を表示します。作業範囲外の衝突は変更せず、未解決と報告してください。
- 作業フォルダーと、再度の終了かどうかの判定には `jq` を使います。`jq` がない環境では、hook の起動場所を検査し、コンフリクトマーカーがなくても終了のたびに警告を表示します。終了は止めません。Git の `pre-push` には不要です。
- `.claude/skills/` はシンボリックリンクです。Windows では、clone する前に Git の `core.symlinks` を有効にしてください(開発者モードか管理者権限が必要です)。無効のままだとリンクがテキストファイルになり、Claude Code がスキルを読めず、`sync-skills.sh` も失敗します。

### スキル

| スキル | 内容 | 出どころ |
|---|---|---|
| `unit-integration-tests` | 単体テスト・結合テストの書き方と、生き残りやすい変異の型 | このリポジトリ |
| `mutator` | 変異テストの導入・実行・結果の読み方 | [`@mizchi/mutator`](https://github.com/mizchi/mutator) の写し |
| `mutation-test-loop` | 生き残った変異をテストで埋める手順 | 同上 |

スキルを足すときは `.agents/skills/<名前>/SKILL.md` を作り、`.claude/skills/<名前>` に `../../.agents/skills/<名前>` へのシンボリックリンクを張ります。

### スキルの更新

`mutator` と `mutation-test-loop` は、パッケージに同梱されたスキルの写しです。

1. Dependabot が週次で `@mizchi/mutator` を調べ、新しい版の更新 PR を出します。公開から 3 日未満の版は、[Dependabot の既定の待機期間](https://docs.github.com/en/code-security/reference/supply-chain-security/dependabot-options-reference#cooldown-)により対象になりません。
2. スキルかライセンスに変更があれば、`dependabot-auto-merge.yml` が PR ブランチ上で写しを直してコミットします。
3. スキル(エージェントへの指示)の差分を確認します。
4. 写しを直したコミットがあれば、PR の **Approve workflows to run** を押して CI を動かします。CI の `check` が、写しとインストール済みパッケージのずれを検査します。
5. 最新のコミットで `check` が成功したら、手動でマージします。この更新は、patch / minor でも自動マージの対象外です。

- 写しを直したコミットの CI は、[承認するまで動きません](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow#triggering-a-workflow-from-a-workflow)。ワークフローのトークンで push するためです。
- Dependabot の元のコミットでは写しの検査が失敗しますが、写しを直したコミットが続いていれば問題ありません。写しを直したコミットがなく `auto-merge` のジョブが失敗している場合は、ログのメッセージに従って直してください。
- 写すスキルは `sync-skills.sh` の一覧で決めています。パッケージに一覧にないスキルが同梱されたとき、写しているスキルがパッケージから消えたとき、`.claude/skills/` のリンクが正しくないときは、同期も検査も失敗します。新しいスキルは中身を確認し、写すなら `skills_to_sync`、写さないなら `skills_to_skip` に足してください。
- 手元で直すときは `bash .github/scripts/sync-skills.sh` を実行します。Dependabot の PR ブランチに push する場合は、コミットメッセージに `[dependabot skip]` を付けてください。付けないと、Dependabot はその PR をリベースしなくなります。

## ライセンス

[Apache License 2.0](./LICENSE)（`Apache-2.0`）

著作権表示は [NOTICE](./NOTICE) に、CLI に組み込んだ `zod` と `yaml` のライセンスは [THIRD_PARTY_NOTICES](./THIRD_PARTY_NOTICES) に記載しています。
ビルドした CLI を配布するときは、`LICENSE`、`NOTICE`、`THIRD_PARTY_NOTICES` を同梱してください。
