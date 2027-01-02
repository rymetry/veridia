# アーキテクチャ概要

本書は、[マスター計画書](../plans/2026-12-27-veridia-architecture-and-plan.md) に基づく `veridia` のシステム境界・資産境界・パッケージ依存方向・ランタイム設計方針・Non-Goals・ハードガードレールの参照仕様です。各ドメイン用語の正式定義は [GLOSSARY.md](../../GLOSSARY.md) を参照してください。

> [!NOTE]
> `packages/` に schema・formal・core・cli の4パッケージの基盤を配置済みです。formal の検算機能は後続で実装します。`packages/` のほかのパッケージと、`core-assets/`・`plugins/` は未実装です。本書は Phase 0 以降の仕様策定・チケット化・実装で遵守すべき構造契約を定義します。

---

## 1. 上流・中流・下流の3層責務境界

`veridia` は品質管理と価値判断を上流・下流の2層で担い、中流（開発コード内部の自動テスト実行）は既存の開発ツールエコシステムへ委ねます。

| 層 | 担当主体 | 責務 | 主な入出力・検証手段 |
|---|---|---|---|
| **① 上流**（仕様・リスク・形式検算） | `veridia` Core（言語非依存） | 要求・リスク配分、対象ごとの検算、独立監査、人間の判断 | Gate 1/2、正規化した診断、`review` と `decide`、Markdown ブリーフ |
| **② 中流**（コード実装・内部ロジック検証） | 開発リポジトリ / PR CI（`veridia` 管轄外） | 実装コード内部の単体・結合テスト、PBT / Stateful MBT、コード変異テストの実行と開発フィードバック | TypeScript: `@tanstack/oracles`（`oracleProperty` / `oracle-gaps`）・`Vitest + fast-check`・`@mizchi/mutator` / 他言語: `Hypothesis`・`proptest`・`rapid` 等 |
| **③ 下流**（システム検証・探索・出荷決裁） | `veridia` Core（実環境ブラックボックス直轄） | 実環境ブラックボックス自動検証、定性・探索的テスト（SBTM チャーター / PROOF / FEW HICCUPPS / ISO 25010 NFR）、Gate 3（異常トリガー発火時のみの動的制御）、Gate 4（`EXIT` 突合・不完全さ受容/Waiver `revisitAt`・証跡封印・ODC 評価・出荷決裁）、Shift-Right 本番/後工程流出還流（`record-escape`） | `IngestAdapter` 取込（`Vitest` JSON 契約 / `Playwright` JSON / `e2e.com --strict-cache`）、SBTM 記録、封印ラン（`qa/runs/RUN-*/`） |

### Dual-Track で分ける検証の責務

Gate 2 または一括承認の後、開発層と `veridia` が次の責務を担います。

1. **Track 1（上流 → 中流）**　`veridia emit` で Markdown のブリーフとシナリオ表を渡します。形式化した範囲と代替検証、境界、受容済みの不完全さを示し、必要に応じて `tanstack-oracles` / `fast-check` のコード例を添えます。
2. **Track 2（上流 → 下流：直轄システム検証導出）**: `veridia` が直接管理するブラックボックス検証（API 契約・Web E2E・Mobile/変動 UI E2E）および SBTM セッションシートを導出します。

### Dual-Emit で共有するケース

承認済みの同じ構造化ケースから、人間向けシナリオと機械向け検証データを導きます。入力・期待値・適用前提・要求との対応を出力別に解釈し直しません。Phase 1 では `emit` 内の `CASE-*` をシナリオ表とブリーフで共有します。違反時にも保存される `proof.json` を開発テストの直接入力にしません。

形式モデルでは Anchor と境界ペアを優先し、残る到達可能な仕様ルールだけに代表点を補います。未導出のルールと理由を示し、代表点の不足だけでは `emit` を止めません。境界導出の `incomplete` では従来どおり出力を止めます。

### Phase 2 の実 API 検証（Track 2）

Vitest で単一の応答と、同じ前提を共有する複数リクエスト間の MR を検証します。検索ではフィクスチャを固定し、全件取得と重複の有無を確認して、OR 検索の ID 集合を各検索の和集合と照合します。包除原理による件数検査と独立した Anchor も併用します。データ変動や全件取得不能は `blocked` とし、適用件数0件を Pass にしません。

Phase 2 の検収では正常系の成功と仕込んだ欠陥の検出を確認し、取込結果と封印した証跡から `CASE-*` を経て要求まで追えるようにします。詳細なスキーマと実装は Phase 2 に決めます。

### 二重管理・逆結合の禁止

- `veridia` は開発リポジトリ側の単体・結合・PBT テストファイルやコードカバレッジ結果へ逆依存・同期管理しません。
- Gate 4 の出荷判定は「対象別の上流承認（形式対象の証明と非形式対象の代替検証）＋下流の直轄ブラックボックス検証（API 契約 / Playwright / `e2e.com` / SBTM）」で自立完結させます。
- 承認前の確認とドリフト検査で同じ旧・新 `watchPaths` の和集合を使い、`qa/` と `.veridia/` をコード監視から除外し、人間が仕様への影響を確認します。流出時も該当する検算・監査・再承認を経て再生成します。

```mermaid
flowchart LR
    UP["① 上流: veridia Core (仕様・リスク・Z3形式検算・Gate 1/2)"]
    MID["② 中流: 開発リポジトリ / PR CI (@tanstack/oracles, Hypothesis 等)"]
    DOWN["③ 下流: veridia Core (ブラックボックス検証・SBTM・Gate 3/4・封印)"]

    UP -->|"Track 1: Shift-Left ブリーフ (一方通行・逆結合なし)"| MID
    UP -->|"Track 2: システム検証テストウェア & 探索チャーター"| DOWN
    DOWN -.->|"Shift-Right 流出還流（分析・再承認）"| UP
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
| `qa/project.yaml`, `qa/features/*.yaml`, `qa/exploratory/*.md`, `qa/questions/Q-*.yaml`, `qa/defects/BUG-*.yaml`, `qa/incompleteness/INC-*.yaml`, `qa/decisions/GATE*.yaml` | **Tier 1（人間の判断正本）** | チームでは Git 管理。機能単位の凝集ファイル（`features/*.yaml`）と運用イベント単位の1件1ファイル分割（`questions/`, `defects/`, `incompleteness/`, `decisions/`）で競合を減らす。決裁だけでなく根拠も保護する |
| `qa/generated/`（`proofs/*.proof.json`, `briefs/*.brief.md`, `specs/*.scenarios.md`） | **Tier 2（機械導出レイヤ）** | ここでの `*` はファイル名の `<featureId>` に対応する（例 `proofs/<featureId>.proof.json`）。 `.gitattributes` で `linguist-generated=true` を指定して PR 差分を自動折りたたみ。**人間・エージェントによる手動編集禁止**。入力・承認・必要な証明・実効ターゲット・生成規則版が同じなら同じ内容を再生成できる |
| `qa/runs/RUN-*/`（`summary.json`, `run-info.json`, `manifest.sha256`） | **マイルストーン封印ラン** | マイルストーン封印ランのみ Git 記録する（日常の PR CI 結果は CI Artifacts のみ）。大容量の動画・トレース本体は Git に置かず、S3 / R2 / CI Artifacts の外部 URI と SHA-256 のみを記録する |
| `.gitignore`, `.gitattributes`, `qa/.gitattributes` | **Git の設定** | `veridia init` が、足りない行だけを先頭に足す（後にある利用者の指定が優先される）。キャッシュと一時ファイルを Git から外す行は、ワークスペースより上のディレクトリの指定にかかわらず足す。折りたたみと改行の行は、上のディレクトリが反対の指定をしていれば、足さずに警告する。`qa/.gitattributes` は成果物の生バイトを保護する（`-text`）。監視コードには適用せず、Git 格納時の内容で照合する |
| `.veridia/index.sqlite` | **ローカル派生検索キャッシュ** | **`.gitignore` 対象（Git 管理外）**。`node:sqlite`（WAL モード + `busy_timeout=5000`）で Tier 1/2 から自動同期され、削除しても再生成できる |

`qa/exploratory/*.md` は既存チャーターの互換パス。SBTM 探索実行記録は Phase 2 で別ディレクトリに分け、名称はその時点で決める。Sealed Run は別の成果物で、Phase 2 に `qa/runs/RUN-*/` の2階層へ対応し、レイアウト・走査・索引・属性（qa 基準の `/runs/** -text`）を移行する。

利用側の `.github/CODEOWNERS` で `/qa/features/**`、`/qa/questions/**`、`/qa/exploratory/**`、`/qa/project.yaml`、`/qa/incompleteness/**`、`/qa/decisions/**` を保護し、所有者定義・検証 CI 自体にも保護を設定する。ブランチ規則で承認を必須にし、変更後の古い承認を取り消す。個人・ローカルでは自己記録と本人性の限界を示す。権限者1名の場合も PR 作成者の自己承認には頼れない。同一行に複数所有者を置くといずれかの承認で足りるため、PO と QA の双方が必要なら別々に強制する。PR 承認と Gate 決裁は別々に必要。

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
| `packages/formal` | 宣言的式 AST → SMT-LIB2 決定論コンパイラ、短命隔離サブプロセス Z3 ランナー（native `z3` / `z3-solver`）、隙間・衝突・空虚な MR・到達性・方針別の一意性・境界ペア逆算 | `packages/schema` | `core`, `ui`, `cli`, `plugin-builder`、任意 JS 評価（`eval` 等） |
| `packages/core` | ファイル単位で原子的な `ArtifactStore` 抽象と実装、`node:sqlite` 派生インデックス、トレーサビリティグラフ、`stale` 自動伝播、`watchPaths` ドリフト検査、Dual-Emit、`IngestAdapter` 3系統（Vitest / Playwright / `e2e.com`）、ログサニタイズ、ラン封印、ODC 集計・流出還流、監査器 | `packages/schema`, `packages/formal` | `ui`, `cli`, `plugin-builder` |
| `packages/ui` | `veridia ui` フロントエンド SPA および `veridia report --static` 用単体静的 PR プレビューバンドラ（XSS 耐性を含む表示・決裁 UI） | `packages/schema` | `formal`, `core`, `cli`, `plugin-builder`（Node ランタイム・SQLite・Z3 への直接結合禁止。実行時は CLI 経由で連携） |
| `packages/cli` | 単一 CLI エントリ（全コマンド `--json` 対応）、`veridia ui` ローカルサーバー起動、3プラットフォーム `PreToolUse` Hook アダプター | `packages/schema`, `packages/formal`, `packages/core`, `packages/ui`（ビルド済みアセット / レポートバンドラ） | `plugin-builder`、`.agents/`・`.claude/`・`.codex/` |
| `packages/plugin-builder` | `core-assets/` と `packages/cli` 軽量コアから `plugins/{claude-code,codex,antigravity}/` をビルドし、厳格スキーマ検証を実行する（**ビルド時専用**） | `packages/schema`（およびビルド入力としての `core-assets/`・`packages/cli` 成果物） | `.agents/`・`.claude/`・`.codex/` の読み取り・同梱。他ランタイムパッケージからの逆 import |

---

## 4. ランタイム設計方針

1. **単一 CLI**　現行ビルドは未圧縮の CLI コア JS 本体に 1,000,000 bytes 未満を強制します。上限に近づいた時点で圧縮の導入を検討します。ソルバ・UI・配布資産は別に計測します。
   - 実行ランタイムは Node.js `^24.24.0 || >=26.0.0`（開発標準 Node.js 24、CI のテストは 24・26 の各系列で検証。`node:sqlite` の RC 移行（Stability 1.2）以降の修正を含む 24 系安定版を下限とする）、パッケージマネージャは `pnpm@12.31.0`、バンドラは `esbuild` を採用します。
   - 全コマンドが `--json` 構造化出力に対応し、人間・3プラットフォーム Thin Plugins・Git Hook・CI・`veridia ui` が同一エンジンを呼び出します。
   - `drift-check` の `<30ms` は固定した10〜20機能・変更なし・温キャッシュでの目標。索引同期と判定を含め、起動込みと処理本体、初回・再構築を分け、OS・Node・件数・試行数・中央値・遅い側を記録する。安全な読み取りと排他を維持する。Phase 2 の `<20ms` は非 Node・未導入リポジトリでのオフライン Hook の起動から早期終了までの別目標。
   - `veridia ui` は明示起動のローカル Web UI とし、バックグラウンド常駐デーモン化しません。CI PR プレビューは `veridia report --static` の単体静的バンドルで配信します。
2. **Z3 短命隔離サブプロセス**:
   - 仕様ルールは宣言的式 AST から SMT-LIB2 へ決定論コンパイルし、任意 JS コード実行を排除します。
   - 存在検査と反例探索で SAT の意味を分け、空虚な領域・MR、違反、未証明を区別します。標準8種に Gate 1 で必須とした `non_unique` を加え、種別と対象 ID の全件を照合します。保証は宣言した範囲に限ります。RBAC は固定ロール・操作・所有者の判定に限り、任意の継承は含めない。複合検索は単一要素の適合、件数・ページ境界まで。複数結果の順序・欠落・重複や更新中の整合性は別途検証する。 複数関数の一意性は未確定の関数群を2組独立に解釈し、対象の出力差を検査します。`where` で仕様関数を呼ぶ場合も、各候補で各 MR の前提と `where` を満たす入力組が必要です。
   - 機能ごとの短命プロセスの期限は終了確認までです。必須検算後の `checkpoint()` は結果の確定で、合格時だけ残り時間を境界導出に使います。終了未確認なら確定済みの結果も破棄します。任意診断は `prove --diagnostics-only` の独立実行で、仕様変異テストも含みます。必須検算の再実行・`checkpoint()`・境界導出・`proof.json` 更新は禁止です。実行結果は公開証明に含めません。
   - 公開証明は形式版・検算意味論版・コンパイラ版・方針・対象集合・入力ハッシュ・決定論的な結果を保持する。証人選択も固定し、自己ダイジェスト欄を除く内容を検査し、決裁に証明識別値を束縛する。実行環境・ソルバの由来と版・設定・時間は証明の外で記録する。ダイジェストだけでは作成者や再計算の正当性を保証できない。重要な検収では信頼する固定版 CLI とソルバで正本から再検算し照合する。内部の数学的計算の再利用は将来の最適化に限り、公開証明の鮮度を緩めない。
   - ソルバ解決優先順位は次の3段階です：`1. OS native z3 (SMT-LIB2)` → `2. workspace z3-solver (WASM)` → `3. ~/.veridia cache`。`PATH` の Z3 とワークスペースの `z3-solver` は固定版と同じ版だけを使い、違えば次へ進みます。`VERIDIA_Z3_PATH` の指定は版を問わず使います。
3. **派生 `node:sqlite` キャッシュ**:
   - `.veridia/index.sqlite` は Node.js 標準の `node:sqlite`（本体は WAL、排他用 DB は MEMORY、`busy_timeout` の既定は 5000 ms）で構築する派生検索キャッシュです。
   - 正本は `qa/` の Tier 1 です。非 Git のローカル運用でも SQLite は再構築可能な派生物として扱い、Git 管理時は追跡から除外します。
4. **`ArtifactStore` 抽象と4層風化防止**:
   - CLI は位置引数の個数を検査して必要な権限だけを渡します。`review` は `ArtifactReader` を使い、正本・派生物・SQLite を更新しません。`decide` の承認時だけ `--review-hash` を必須とし、現在の入力・監査・証明との一致を検査します。
   - Gate 2・一括の `review` は旧・新両パターンと一致パス・内容の識別値を表示し、`reviewHash` に含める。`decide` は承認直前に再照合し、両パターンと識別値を決裁に保存する。コードだけの変更では公開証明を失効させない。
   - Git 管理下の作業ツリーは Git 属性と `core.autocrlf` を反映した保存形式で、送信・CI のツリーは無変換の blob で比較する。バイナリを含む一律の改行置換は行わない。安全に比較できない場合はハッシュ発行・承認を止め、検査で判定不能とする。
   - 以前の設計承認がなく初回コミット前（unborn `HEAD`）なら、旧範囲を空として Git 保存形式で初回レビューする。非 Git と確認できた場合は初回のみ旧範囲を空とし、生バイトで比較する。以降は決裁の旧定義を使う。Git 照会失敗は判定不能とし、比較方式が変われば再レビュー・再決裁を求める。
   - 協調する書込は、関連正本・前提決裁・証明の再読込から決裁確定まで共通の排他範囲に置く。単一ファイルの rename だけに頼らない。外部編集は直前に再検査し、検査後の変更は次の鮮度・ドリフト検査で検出する。外部プロセスとの原子性は保証しない。
   - `answer` と `decide`（差し戻しを含む）は呼出側が書込前に発行・保持する `--operation-id <id>` を必須とする。同一 ID・同内容は既確定結果を返し、異内容は拒否する。決裁は一意名で追記。回答は初回のみ未回答を条件とし、再裁定には `--expected-answer-hash <hash>` で直前の回答版を指定する。比較から置換まで排他し、操作 ID・内容と結果の履歴を正本に残す。再送で後続の判断を巻き戻さない。正本確定と SQLite 同期の成否を分け、出力失敗・中断後も同じ ID で復旧する。
   - `review` と `answer` は通常表示・JSON に現在の `answerHash` を示す。旧回答は操作 ID を `null` として導出し、初回再裁定時に旧回答と版を残す。再送時も過去の結果と現在版を区別する。
   - `DecisionAudit` は既存4項目の読取互換を維持し、独立期待値と根拠・不一致・未確認事項を任意項目として追加する。提示した監査要約全体を `reviewHash` に含め、承認時に再照合して保存する。
   - ブリーフとシナリオ表は入力・承認・証明識別値・`featureId`・対象要求集合・実効出力ターゲット・生成規則版から共通の生成単位 ID を導出し、各内容のダイジェストを付ける。`check` / `pr-check` は期待 ID を再導出し、欠落・混在・旧世代・手編集を拒否する。
   - 旧世代とは、記録された実効ターゲットに対し、現行の入力・承認・証明識別値・生成規則版から再計算した生成単位 ID が一致しないものをいう。別ターゲットへ再生成後も、以前の対応ターゲットの2件がそろい、現行の根拠で ID と各内容が一致すれば有効とする。
   - 正本・決裁・必要な証明と境界が有効なら、同一機能の出力先 Markdown 2件の不整合は通常の再 `emit` で復旧する。上書き対象を示し、手編集分は失われることを明示する。`ArtifactStore` の原子性は1ファイル単位。証明改変は再 `prove` と必要な再承認で復旧する。
   - `watchPaths` のドリフトと `revisitAt` の期限を4層で検査します。①エージェントは Phase 1 の運用手順から Phase 2 の Hook へ移行。②任意の Git `pre-push` と③ `status` の表示は Phase 1、`ui` の表示は Phase 3。④ Phase 1 の `pr-check` を利用側 CI に組み込み、投稿とブランチ保護を設定します。

### 承認と失効の単位

Gate 1 は機能パスと計画部分（版・ID・題名・watchPaths・Tailoring・要求・出典・配分・保証方針・軽量化判断）の正規化 JSON、関連する plan の Q / INC の生バイトを束縛。書式だけの変更や設計追記では失効しない。Gate 2・一括・公開証明は機能ファイル全体、関連する全 scope の Q / INC と外部チャーターをパスと生バイトの SHA-256 で束縛する。決裁自身は除く。関連ファイルの追加・削除・改名・1文字変更で当該対象の公開証明・監査・決裁・生成物を失効させる。無関係な機能には波及させない。

一括から個別 Gate 2 承認へ移るには、一括より後の新しい個別 `GATE1-*` 承認が必要。`GATE12-*` の直接参照も一括以前の承認の再利用も認めない。差し戻しは可能で、同刻の相反は再決裁とする。必須検算が `complete` なら境界だけが `incomplete` でも設計承認は可能だが、`emit` は不可。再 `prove` で境界が完成して証明識別値が変われば、Gate 2 または一括の再レビュー・再承認後に出力する。

`qa/project.yaml` はセクションごとの正規化ハッシュを使う。`schemaVersion` は解釈に依存する全成果物、`valueProfile` は Gate 1 と関連判断、`commonAssumptions` は計画・関連証明・監査・決裁・生成物、`exitCriteria` は Gate 1 と Gate 4 に束縛し、前提承認の失効を後段へ伝播する。`allowedEnvironments` は実行層で許可・環境承認・実行証跡を再評価し、実行中は Gate 3 へ。環境だけの変更で上流を失効させない。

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
| **仕様捏造ブレーカー** | 曖昧な要件を推測で確定しない | `evaluate-loop` で根拠のない修正を初回から止め、`Q-*` に戻す。必須検算の異常・未証明を承認に使わない |
| **Tier 2 手動編集禁止** | `qa/generated/` 配下を人間・エージェントが直接編集してはならない | 仕様は Tier 1 で変更し、Tier 2 は `prove` / `emit` で更新する。有効な生成根拠からの復旧や明示的なターゲット変更には Tier 1 の変更を要しない。`.gitattributes` の `linguist-generated=true` と `veridia check` の整合性検証で乖離を検知する |
| **失効後の決裁禁止** | 最新の有効な前提なしで後段を通さない | Gate 1 の差し戻しも伝播させる。再承認後に古い失効履歴だけで止めない。実行中の上流承認失効または `allowedEnvironments` 変更で Gate 3 を発火し、前提承認と実行許可が有効になるまで Gate 4 を止める。環境単独の変更は上流承認を維持する |
| **本番環境の二段遮断** | `qa/project.yaml` の `allowedEnvironments` 外（本番環境等）へテスト実行・破壊的操作を行ってはならない | 第1段: 実行前に `veridia preflight` が `playwright.config.*`・`e2e.config.*`・`.env*` の接続先 URL を静的検査して遮断する。第2段: 3プラットフォーム `PreToolUse` Hook アダプターがシェル・ブラウザ・`adb` 等の許可外アクセスを実行前にブロックする |
| **`e2e.com` 統制（`agent.assert()` 禁止・`--strict-cache` 強制）** | `agent.assert()` による AI 自己採点を行ってはならない。回帰実行でキャッシュミスによるライブ LLM 迂回（`modelCalls > 0`）を無条件 Pass にしてはならない | `agent.assert()` は `script-auditor` が P1 指摘し、`agent.act()` は単一操作粒度＋直後の決定論的 `expect()` に限定する。`CanonicalResult` に `executionMode`（`deterministic` / `replay_cache` / `live_llm`）と `modelCalls` を記録し、`--strict-cache` 時は `modelCalls > 0` を Gate 3 / 要確認 Fail へ倒す。基盤障害は `runner_infra`（`blocked`）へ分離する |
| **ログ・証跡への機密混入禁止** | JWT・Bearer・Cookie・API キー・入力履歴等の機密情報をログや証跡へ残してはならない | Android は `adb logcat --pid` を強制し、Gboard クリップボード履歴・iOS `simctl log`・認証情報を `veridia sanitize-log` で除去する。Phase 2 で導入する `veridia check` の自動スキャンと Gate 4 前の `evidence-auditor` 監査で二重確認する |
| **開発専用資産の配布混入禁止** | `veridia` 開発専用の `.agents/`・`.claude/`・`.codex/` を `core-assets/` や `plugins/*/` へ混入させてはならない | `packages/plugin-builder` は `core-assets/` のみを入力ソースとし、ビルド時の厳格スキーマ検証および CI の `git diff --exit-code plugins/` で境界違反を遮断する |
