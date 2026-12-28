# アーキテクチャ概要

本書は、[マスター計画書](../plans/2026-12-27-veridia-architecture-and-plan.md) に基づく `veridia` のシステム境界・資産境界・パッケージ依存方向・ランタイム設計方針・Non-Goals・ハードガードレールの参照仕様です。各ドメイン用語の正式定義は [GLOSSARY.md](../../GLOSSARY.md) を参照してください。

> [!NOTE]
> 実装済みなのは、`packages/` の schema・formal・core・cli です。`packages/` のほかのパッケージと、`core-assets/`・`plugins/` は未実装です。本書は Phase 0 以降の仕様策定・チケット化・実装で遵守すべき構造契約を定義します。

---

## 1. 上流・中流・下流の3層責務境界

`veridia` は品質管理と価値判断を上流・下流の2層で担い、中流（開発コード内部の自動テスト実行）は既存の開発ツールエコシステムへ委ねます。

| 層 | 担当主体 | 責務 | 主な入出力・検証手段 |
|---|---|---|---|
| **① 上流**（仕様・リスク・形式検算） | `veridia` Core（言語非依存） | 要求・仕様整理、既存システムの中立事実観察（`observe-behavior`）、Gate 1（価値プロファイル・リスク評価・Tailoring・検証配分・S.M.A.R.T. `EXIT` 基準）、宣言的ルール AST＋Z3 静的証明（隙間 `SAT` / 衝突 `UNSAT` / 曖昧さ `f1≠f2` / 死んだルール / 境界ペア逆算）、Gate 2（仕様境界裁定・`High` リスク Defeater 反証決裁） | Tier 1 正本（`qa/project.yaml`, `qa/features/*.yaml`, `qa/decisions/*`）、Tier 2 証明・シナリオ、Shift-Left 開発ブリーフ |
| **② 中流**（コード実装・内部ロジック検証） | 開発リポジトリ / PR CI（`veridia` 管轄外） | 実装コード内部の単体・結合テスト、PBT / Stateful MBT、コード変異テストの実行と開発フィードバック | TypeScript: `@tanstack/oracles`（`oracleProperty` / `oracle-gaps`）・`Vitest + fast-check`・`@mizchi/mutator` / 他言語: `Hypothesis`・`proptest`・`rapid` 等 |
| **③ 下流**（システム検証・探索・出荷決裁） | `veridia` Core（実環境ブラックボックス直轄） | 実環境ブラックボックス自動検証、定性・探索的テスト（SBTM チャーター / PROOF / FEW HICCUPPS / ISO 25010 NFR）、Gate 3（異常トリガー発火時のみの動的制御）、Gate 4（`EXIT` 突合・不完全さ受容/Waiver `revisitAt`・証跡封印・ODC 評価・出荷決裁）、Shift-Right 本番/後工程流出還流（`record-escape`） | `IngestAdapter` 取込（`Vitest` JSON 契約 / `Playwright` JSON / `e2e.com --strict-cache`）、SBTM 記録、封印ラン（`qa/runs/RUN-*/`） |

### 一方通行の Shift-Left 引き渡し（Dual-Track 分岐と逆結合禁止）

Gate 2 の承認後、テスト実装は以下の2トラックへ明確に分岐します。

1. **Track 1（上流 → 中流：一方通行の引き渡し）**: `veridia emit` が PR / Issue 貼付用の Shift-Left 開発ブリーフ（確定仕様ルール、Z3 導出境界シード、TS 向け `@tanstack/oracles` の `oracleProperty` 法則ひな形・`oracle-gaps` 重点モジュール指針、他言語向け PBT 指針、受容した不完全さ）を出力した時点で、開発コード内部のテストに対する `veridia` の責務は完了します。
2. **Track 2（上流 → 下流：直轄システム検証導出）**: `veridia` が直接管理するブラックボックス検証（API 契約・Web E2E・Mobile/変動 UI E2E）および SBTM セッションシートを導出します。

**二重管理・逆結合の禁止ルール**:
- `veridia` は開発リポジトリ側の単体・結合・PBT テストファイルやコードカバレッジ結果へ逆依存・同期管理しません。
- Gate 4 の出荷判定は「上流の仕様証明＋下流の直轄ブラックボックス検証（API 契約 / Playwright / `e2e.com` / SBTM）」で自立完結させます。
- 開発コードの変更による仕様との乖離は、テストファイルの逆解析ではなく `watchPaths` ドリフト検査（`veridia drift-check`）で検知し、人間の判断のもと Tier 1 を更新します。

```mermaid
flowchart LR
    UP["① 上流: veridia Core (仕様・リスク・Z3形式検算・Gate 1/2)"]
    MID["② 中流: 開発リポジトリ / PR CI (@tanstack/oracles, Hypothesis 等)"]
    DOWN["③ 下流: veridia Core (ブラックボックス検証・SBTM・Gate 3/4・封印)"]

    UP -->|"Track 1: Shift-Left ブリーフ (一方通行・逆結合なし)"| MID
    UP -->|"Track 2: システム検証テストウェア & 探索チャーター"| DOWN
    DOWN -.->|"Shift-Right 流出還流 (record-escape: Anchor/MR 1行追加)"| UP
    MID -.->|"watchPaths 変更検知のみ (drift-check)"| UP
```

---

## 2. リポジトリ資産境界

資産境界は **「`veridia` 開発リポジトリ（モノレポ）内」** と **「`veridia` を導入した利用側リポジトリ内」** の2つに厳格分離します。

### 2.1 `veridia` 開発リポジトリ内の境界

| パス | 位置づけ | 編集・配布ルール |
|---|---|---|
| `.agents/`, `.claude/`, `.codex/` | **`veridia` 開発専用資産**（`repo-template` 由来の安全 Hooks、開発用スキル正本 `.agents/skills/`、各エージェント設定） | **配布除外（厳格分離）**。ユーザー配布物へ一切混入させない |
| `core-assets/` | **Thin Plugins の単一ソース**（`skills/` 7種、`agents/` 4独立ロール、`guides/` 3種、`rules/base-rules.md`） | ユーザー向けプラグインの正本。変更は必ずここで行う |
| `plugins/{claude-code,codex,antigravity}/` | **自動生成される3プラットフォーム配布プラグイン**（MCP 定義なし・軽量コア同梱） | `packages/plugin-builder` による自動生成物。手動編集を禁じ、CI で `git diff --exit-code plugins/` 同期検証を行う |
| `packages/` | TypeScript モノレポのコア実装（6パッケージ） | CLI / コア / UI / プラグインビルダーの実装ソース |
| `docs/` | マスター計画書（`plans/`）およびアーキテクチャ仕様（`architecture/`） | 設計正本・参照ドキュメント |

### 2.2 利用側リポジトリ内の境界（`qa/` と `.veridia/`）

| パス | 分類 | Git 管理・運用ルール |
|---|---|---|
| `qa/project.yaml`, `qa/features/*.yaml`, `qa/exploratory/*.md`, `qa/questions/Q-*.yaml`, `qa/defects/BUG-*.yaml`, `qa/incompleteness/INC-*.yaml`, `qa/decisions/GATE*.yaml` | **Tier 1（人間の判断正本）** | Git 管理。機能単位の凝集ファイル（`features/*.yaml`）と運用イベント単位の1件1ファイル分割（`questions/`, `defects/`, `incompleteness/`, `decisions/`）により並列ブランチでのマージ競合をゼロ化する。`qa/decisions/**` は GitHub `CODEOWNERS` で決裁権限を統制する |
| `qa/generated/`（`proofs/*.proof.json`, `briefs/*.brief.md`, `specs/*.scenarios.md`） | **Tier 2（機械導出レイヤ）** | `.gitattributes` で `linguist-generated=true` を指定して PR 差分を自動折りたたみ。**人間・エージェントによる手動編集禁止**。Tier 1 からいつでも決定論的に再生成可能 |
| `qa/runs/RUN-*/`（`summary.json`, `run-info.json`, `manifest.sha256`） | **マイルストーン封印ラン** | マイルストーン封印ランのみ Git 記録する（日常の PR CI 結果は CI Artifacts のみ）。大容量の動画・トレース本体は Git に置かず、S3 / R2 / CI Artifacts の外部 URI と SHA-256 のみを記録する |
| `.gitignore`, `.gitattributes`, `qa/.gitattributes` | **Git の設定** | `veridia init` が、足りない行だけを先頭に足す（後にある利用者の指定が優先される）。キャッシュと一時ファイルを Git から外す行は、ワークスペースより上のディレクトリの指定にかかわらず足す。折りたたみと改行の行は、上のディレクトリが反対の指定をしていれば、足さずに警告する。`qa/.gitattributes` は、成果物を Git の改行変換から外す（`-text`）。変換で中身が変わると、編集していない承認や生成物のハッシュが合わなくなるため |
| `.veridia/index.sqlite` | **ローカル派生検索キャッシュ** | **`.gitignore` 対象（Git 管理外）**。`node:sqlite`（WAL モード + `busy_timeout=5000`）で Tier 1/2 から自動同期され、削除しても再生成できる |

---

## 3. パッケージ層境界と依存方向

`packages/` 配下の6パッケージは単方向の非巡回グラフ（DAG）を構成し、循環依存を禁止します。

```mermaid
flowchart TB
    SCHEMA["packages/schema (Zod スキーマ・式AST・共通型)"]
    FORMAL["packages/formal (SMT-LIB2 コンパイラ・Z3 短命隔離ランナー)"]
    CORE["packages/core (ArtifactStore・node:sqlite・Dual-Emit・IngestAdapter・監査器)"]
    UI["packages/ui (veridia ui SPA・静的 PR プレビューバンドラ)"]
    CLI["packages/cli (単一 CLI エントリ・UI 起動・PreToolUse Hook アダプター)"]
    BUILDER["packages/plugin-builder (ビルド時専用: Thin Plugin 生成・スキーマ検証)"]
    ASSETS["core-assets/ (Thin Plugins 単一ソース)"]
    PLUGINS["plugins/{claude-code,codex,antigravity}/ (自動生成配布物)"]

    FORMAL --> SCHEMA
    CORE --> SCHEMA
    CORE --> FORMAL
    UI --> SCHEMA
    CLI --> SCHEMA
    CLI --> FORMAL
    CLI --> CORE
    CLI --> UI
    BUILDER --> SCHEMA
    BUILDER -.->|"ビルド入力 (バンドル・検証)"| CLI
    BUILDER -.->|"ビルド入力 (単一ソース)"| ASSETS
    BUILDER -->|"自動生成"| PLUGINS
```

| パッケージ | 責務 | 許可される内部依存 | 禁止される依存 |
|---|---|---|---|
| `packages/schema` | Tier 1 YAML、宣言的式 AST、CanonicalResult、ODC、9状態 Bug、Incompleteness/Waiver、Gate Decision の Zod スキーマ・型定義 | なし（最下層） | 他の全 `packages/*`、外部 I/O・SQLite・Z3 ランタイム |
| `packages/formal` | 宣言的式 AST → SMT-LIB2 決定論コンパイラ、短命隔離サブプロセス Z3 ランナー（native `z3` / `z3-solver`）、隙間・衝突・一意性・死んだルール・境界ペア逆算 | `packages/schema` | `core`, `ui`, `cli`, `plugin-builder`、任意 JS 評価（`eval` 等） |
| `packages/core` | アトミック `ArtifactStore` 抽象と実装、`node:sqlite` 派生インデックス、トレーサビリティグラフ、`stale` 自動伝播、`watchPaths` ドリフト検査、Dual-Emit、`IngestAdapter` 3系統（Vitest / Playwright / `e2e.com`）、ログサニタイズ、ラン封印、ODC 集計・流出還流、監査器 | `packages/schema`, `packages/formal` | `ui`, `cli`, `plugin-builder` |
| `packages/ui` | `veridia ui` フロントエンド SPA および `veridia report --static` 用単体静的 PR プレビューバンドラ（XSS 耐性を含む表示・決裁 UI） | `packages/schema` | `formal`, `core`, `cli`, `plugin-builder`（Node ランタイム・SQLite・Z3 への直接結合禁止。実行時は CLI 経由で連携） |
| `packages/cli` | 単一 CLI エントリ（全コマンド `--json` 対応）、`veridia ui` ローカルサーバー起動、3プラットフォーム `PreToolUse` Hook アダプター | `packages/schema`, `packages/formal`, `packages/core`, `packages/ui`（ビルド済みアセット / レポートバンドラ） | `plugin-builder`、`.agents/`・`.claude/`・`.codex/` |
| `packages/plugin-builder` | `core-assets/` と `packages/cli` 軽量コアから `plugins/{claude-code,codex,antigravity}/` をビルドし、厳格スキーマ検証を実行する（**ビルド時専用**） | `packages/schema`（およびビルド入力としての `core-assets/`・`packages/cli` 成果物） | `.agents/`・`.claude/`・`.codex/` の読み取り・同梱。他ランタイムパッケージからの逆 import |

---

## 4. ランタイム設計方針

1. **単一高速 CLI（`<600KB` コア・デーモンレス）**:
   - 実行ランタイムは Node.js `>=22.13.0`（開発標準 Node.js 24）、パッケージマネージャは `pnpm@10.8.0`、バンドラは `esbuild` を採用します。
   - 全コマンドが `--json` 構造化出力に対応し、人間・3プラットフォーム Thin Plugins・Git Hook・CI・`veridia ui` が同一エンジンを呼び出します。
   - 応答性能目標として、`veridia drift-check` は `<30ms`、`qa/project.yaml` 不在時の非 Node リポジトリ向け `PreToolUse` Hook はオフライン起動 `<20ms`（数 ms で即時通過）を維持します。
   - `veridia ui` は明示起動のローカル Web UI とし、バックグラウンド常駐デーモン化しません。CI PR プレビューは `veridia report --static` の単体静的バンドルで配信します。
2. **Z3 短命隔離サブプロセス**:
   - 仕様ルールは宣言的式 AST から SMT-LIB2 へ決定論コンパイルし、任意 JS コード実行を排除します。
   - Z3 はハードタイムアウト付きの短命隔離サブプロセスとして起動し、常駐プロセスでの WASM メモリリーク・デッドロックを根絶します。
   - ソルバ解決優先順位は次の3段階です：`1. OS native z3 (SMT-LIB2)` → `2. workspace z3-solver (WASM)` → `3. ~/.veridia cache`。
3. **派生 `node:sqlite` キャッシュ**:
   - `.veridia/index.sqlite` は Node.js 標準の `node:sqlite`（WAL モード + `busy_timeout=5000`）で構築する派生検索キャッシュです。
   - 正本は常に Git 上の `qa/`（Tier 1）であり、SQLite ファイルは gitignore 対象かついつでも再構築可能とします。
4. **`ArtifactStore` 抽象と4層風化防止**:
   - ファイル読み書きはアトミックな `ArtifactStore` 抽象インターフェース越しに行い、初期フェーズは Git ネイティブ分割ストレージでサーバー維持費ゼロを実現しつつ、将来の共有サーバー拡張口を確保します。
   - `watchPaths` ドリフト検査と `incompleteness/*.yaml` の `revisitAt` 期限検査は、同一の `veridia drift-check` を **①エージェント Hook・②ローカル Git `pre-push`・③`veridia ui` / `veridia status` 起動時・④リモート CI（`veridia pr-check`）** の4層で実行し、CI 非依存で仕様風化を防ぎます。

---

## 5. Non-Goals（作らないもの）

以下の4領域は意図的にスコープ外とし、実装しません。

1. **独自の PBT / Stateful MBT ランタイムライブラリの自作禁止**: `fast-check` ラッパーや参照モデル実行エンジンは自作せず、TypeScript 開発層では `@tanstack/oracles`（`oracleProperty`）や素の `Vitest + fast-check`、他言語では `Hypothesis` / `proptest` / `rapid` 等を出力ターゲットとして活用します。
2. **独自のコード変異テストエンジンの自作禁止**: ソースコードへのミュータント注入は `@tanstack/oracles` の `oracle-gaps` や `@mizchi/mutator` 等の開発層ツールに委ねます。
3. **ローカル `stdio` MCP サーバーおよび暗黙の常駐デーモンの禁止**: コンテキスト消費、常駐プロセスでの Z3 WASM メモリリーク／デッドロック、3プラットフォーム間の MCP 設定非互換を根絶するため、単一 CLI と Thin Plugins（実ファイル生成）に一本化します。
4. **初期フェーズの中央集権 DB サーバー常時必須構成の禁止**: PostgreSQL 等の常時稼働 DB サーバーを前提とせず、Git ネイティブ分割ストレージ＋派生 `node:sqlite`＋CI 静的プレビューでチーム運用を完結させます（将来拡張は `ArtifactStore` 抽象のみで備えます）。

*(補足: 旧 Python 版の Markdown 表 DB 構造および旧 186 テスト互換縛りは継承しません。)*

---

## 6. 禁止ルール・ハードガードレール

以下のルールは実装・スキル・CLI・CI 全体を通じて例外なく強制する不変条件です。

| ガードレール | 禁止事項・不変条件 | 強制メカニズム |
|---|---|---|
| **循環オラクル禁止** | 既存実装の挙動を無批判に正解（期待値・Anchor・MR）として確定してはならない | 中立観察ロール `observe-behavior` から合否判定・期待値確定権限を剥奪し、仕様不明点は `Q-*` で人間裁定へ回す。独立コンテキストの敵対的チェッカー3種（`redteam-auditor` / `script-auditor` / `evidence-auditor`）で Maker-Checker 分離を維持する |
| **仕様捏造ブレーカー** | 仕様書自体の矛盾（`UNSAT`）や未定義の隙間（`SAT`）を AI が自己判断で補完・捏造してはならない | 二段自己検証ループ（内側 `veridia check/prove` 最大3回 × 外側敵対的監査最大3回）において、翻訳ミスではなく仕様矛盾／未定義隙間を検出した瞬間に内側ループを即停止し、`Q-*` / Gate 2 人間裁定へ提示する。外側も3往復未収束または解釈対立時は両論併記でエスカレーションする |
| **Tier 2 手動編集禁止** | `qa/generated/` 配下を人間・エージェントが直接編集してはならない | 変更は必ず Tier 1 を更新して再生成する。`.gitattributes` の `linguist-generated=true` と `veridia check` の整合性検証で乖離を検知する |
| **承認 `stale` 時の Gate 4 通過禁止** | 上流 Tier 1 変更後に再検算・差分確認されていない `stale` 状態のまま Gate 4（出荷決裁）を通過させてはならない | `qa/decisions/GATE*.yaml` に承認時点の Tier 1 SHA-256 ハッシュを記録し、1文字変更でも下流生成物と承認を自動で `stale` 降格させる。実行中の `stale` 化は Gate 3 を発火し、再承認まで Gate 4 をブロックする |
| **本番環境の二段遮断** | `qa/project.yaml` の `allowedEnvironments` 外（本番環境等）へテスト実行・破壊的操作を行ってはならない | 第1段: 実行前に `veridia preflight` が `playwright.config.*`・`e2e.config.*`・`.env*` の接続先 URL を静的検査して遮断する。第2段: 3プラットフォーム `PreToolUse` Hook アダプターがシェル・ブラウザ・`adb` 等の許可外アクセスを実行前にブロックする |
| **`e2e.com` 統制（`agent.assert()` 禁止・`--strict-cache` 強制）** | `agent.assert()` による AI 自己採点を行ってはならない。回帰実行でキャッシュミスによるライブ LLM 迂回（`modelCalls > 0`）を無条件 Pass にしてはならない | `agent.assert()` は `script-auditor` が P1 指摘し、`agent.act()` は単一操作粒度＋直後の決定論的 `expect()` に限定する。`CanonicalResult` に `executionMode`（`deterministic` / `replay_cache` / `live_llm`）と `modelCalls` を記録し、`--strict-cache` 時は `modelCalls > 0` を Gate 3 / 要確認 Fail へ倒す。基盤障害は `runner_infra`（`blocked`）へ分離する |
| **ログ・証跡への機密混入禁止** | JWT・Bearer・Cookie・API キー・入力履歴等の機密情報をログや証跡へ残してはならない | Android は `adb logcat --pid` を強制し、Gboard クリップボード履歴・iOS `simctl log`・認証情報を `veridia sanitize-log` で除去する。`veridia check` の自動スキャンと Gate 4 前の `evidence-auditor` 監査で二重確認する |
| **開発専用資産の配布混入禁止** | `veridia` 開発専用の `.agents/`・`.claude/`・`.codex/` を `core-assets/` や `plugins/*/` へ混入させてはならない | `packages/plugin-builder` は `core-assets/` のみを入力ソースとし、ビルド時の厳格スキーマ検証および CI の `git diff --exit-code plugins/` で境界違反を遮断する |
