# `veridia` 最終方針・アーキテクチャ設計・段階的実装計画書（v6 Master Plan）

- **作成日**: 2026-12-27
- **プロジェクト名**: **`veridia`** — 統合ソフトウェア品質管理 × ニューロシンボリック価値判断基盤
- **Step 2 合意**　[親仕様 #4](https://github.com/rymetry/veridia/issues/4) と同期。以下は実装目標で、現在使えるコマンドは [README](../../README.md) を参照。
- **ベース基盤・思想継承**:
  - **開発リポジトリ基盤**: `rymetry/repo-template`（`pnpm@10.8.0` / Node 24 / SHA ピン留め CI / `@mizchi/mutator` / 開発安全 Hooks）
  - **QA ガバナンス思想継承**: `jam0824/ai_test_management_skills` の核心規律（循環オラクル禁止、推測の質問化、Maker-Checker 分離、中立事実観察、中間層素通り禁止トレーサビリティ、SBTM/PROOF/FEW HICCUPPS、本番環境保護）※旧 Python 版の Markdown 表 DB 構造・旧 186 テスト互換縛りは刷新
  - **形式検算・オラクル設計**: 基底ケース（Anchor）＋メタモルフィック関係（MR）＋SMT ソルバ（Z3）による仕様隙間・矛盾の事前消去および Dual-Emit パイプライン
  - **理論・国際規格準拠**: ISO/IEC/IEEE 29119-2、ISTQB CTFL v4.0 / CTAL-TM v3.0、ISO/IEC 25010、テストオラクル基礎理論（Staats et al., ICSE 2011）、Assurance 2.0 / 消去帰納法（Rushby & Goodenough, ISO/IEC/IEEE 15026-2）、直交欠陥分類 ODC（Chillarege）

---

## 1. ビジョンと全体方針（Executive Summary）

`veridia` は、AI 時代のソフトウェア開発における最大の品質リスクである **「AI 同士の共倒れ（仕様の読み違い共有・循環オラクル汚染）」** と **「テストケース肥大化による人間のレビュー形骸化・仕様風化」** を同時に解決するための、**品質管理（Quality Management）と価値判断（Value Judgment）の統合基盤**である。

### 1.1 5つの基本設計原則

1. **人間のレビュー対象（Tier 1）の極小化と価値判断への集中**:
   価値・配分、要求と出典、設計・反証、質問・台帳・決裁を判断単位で保守する。機能あたりの行数を制限せず、機械的に展開できるシナリオは Tier 2 へ分ける。
2. **「4ゲート × Assurance 2.0」による正直な品質ガバナンス**:
   Tailoring・ODC、形式化した範囲の検算、独立監査と人間の決裁を組み合わせる。形式検算が通っても、業務要件の解釈や未モデル化領域の正しさは保証できない。
3. **上流・中流・下流の美しい3層補完（車輪の再発明ゼロ）**:
   `veridia` は **上流（言語非依存の仕様検算・価値判断・Shift-Left 引き渡し）** と **下流（ブラックボックスシステム検証・探索的テスト・証跡封印・出荷決裁）** を担い、**中流（コード内部の単体・結合・PBT・ミューテーションテスト実行）** は `@tanstack/oracles`（TS）や `Hypothesis`（Python）等の既存開発ツールへ Shift-Left ブリーフとして一方通行で引き渡す。開発コードのテストファイルと QA 基盤の二重管理・逆結合を作らない。
4. **MCP サーバーを廃した「単一高速 CLI ＋ Thin Plugins ＋ `veridia ui`」構成**:
   常駐 `stdio` MCP サーバーやバックグラウンドデーモンを持たず、人間・AI エージェント（Claude Code / OpenAI Codex / Google Antigravity）・Git Hook・CI・ローカル Web UI の全員が同一の単一 CLI / コアエンジンを呼び出すシンプルで壊れない構造を採る。
5. **チーム開発・非 Node リポジトリ・CI 非依存の継続メンテナンス**:
   機能とイベントごとにファイルを分け、競合を検出する。決裁とその根拠を CODEOWNERS とブランチ規則で保護し、ローカルでもドリフトを検知する。

### 1.2 明確な Non-Goals（作らないもの）

- **独自の PBT / Stateful MBT ランタイムライブラリの自作はしない**: `fast-check` ラッパーや参照モデル実行エンジンは作らず、TypeScript 開発層では `@tanstack/oracles`（`oracleProperty`）や素の `Vitest + fast-check` を標準出力ターゲットとして活用する。
- **独自のコード変異テストエンジンの自作はしない**: コードへのミュータント注入は `@tanstack/oracles` の `oracle-gaps` や `@mizchi/mutator` 等の開発層ツールに委ねる。
- **ローカル `stdio` MCP サーバーや暗黙の常駐デーモンは作らない**: コンテキスト消費・常駐プロセスの Z3 WASM メモリリーク／デッドロック・3プラットフォーム間の MCP 設定非互換を根絶するため、CLI と Thin Skills に一本化する。
- **初期フェーズでの重厚な中央集権 DB サーバー（PostgreSQL 常時必須構成）は採らない**: Git ネイティブ分割ストレージ＋派生 `node:sqlite` インデックス＋CI プレビュー配信でサーバー維持費ゼロのチーム運用を実現しつつ、`ArtifactStore` 抽象インターフェースにより将来の共有サーバー拡張口のみ確保する。

---

## 2. エコシステム境界と全体アーキテクチャ

### 2.1 上流・中流・下流の3層サンドイッチ構造（`TanStack Oracles` 等との補完関係）

**Dual-Track** は承認後の責務を分ける。Track 1 は開発層へ検証指針を一方通行で渡し、Track 2 は `veridia` が実環境でのブラックボックス検証と探索を担う。

**Dual-Emit** は承認済みの同じ構造化ケースから人間向けのシナリオと機械向けの検証データを導出する。入力・期待値・適用前提・要求との対応を出力ごとに解釈し直さない。Phase 1 の引き渡しは §5.3、Phase 2 の実 API 検証は §4.1 と §8 に定める。

```mermaid
flowchart TB
    subgraph UP["① 上流：仕様・リスク・形式検算レイヤ（veridia Core — 言語非依存）"]
        REQ["要求・仕様整理 / 既存システム事実観察 (observe-behavior)"]
        G1["Gate 1: 価値ルーブリック・リスク評価・Tailoring・検証配分"]
        Z3["宣言的 AST・Anchor・MR<br>必須検算（空虚な MR も検出）と独立した任意診断"]
        G2["Gate 2: 承認前レビュー・必要な独立監査・反証の裁定"]
        REQ --> G1
        G1 -->|形式対象| Z3 --> G2
        G1 -->|非形式対象の配分・代替検証| G2
    end

    subgraph MID["② 中流：コード実装・内部ロジック検証レイヤ（開発リポジトリ / PR CI 責務）"]
        BRIEF["Shift-Left 開発ブリーフ（一方通行の引き渡し・二重管理なし）<br>確定法則 + Z3境界シード + @tanstack/oracles (oracleProperty) 等ひな形"]
        DEVTEST["開発コード層テスト実行<br>TS: @tanstack/oracles (fast-check MBT/PBT + oracle-gaps 変異検査)<br>他言語: Hypothesis / proptest / rapid / 単体・結合テスト"]
        BRIEF --> DEVTEST
    end

    subgraph DOWN["③ 下流：システム検証・探索・出荷決裁レイヤ（veridia Core — 実環境ブラックボックス）"]
        BB["ブラックボックス自動検証（承認済みケースと実環境）<br>API 契約・複数リクエストの MR（Vitest） / Web (Playwright JSON) / Mobile・変動UI (e2e.com --strict-cache)"]
        SBTM["定性・探索的テスト (SBTM チャーター + PROOF + NFRチェックリスト)"]
        G3["Gate 3: モニタリング & 動的制御（異常トリガー発火時のみ起動）"]
        G4["Gate 4: 完了判定・不完全さ受容/Waiver(revisitAt)・証跡封印・ODCプロセス評価"]
        ESC["Shift-Right 本番/後工程流出還流 (受容済み領域 vs 基準/プロセス盲点の峻別)"]
        BB & SBTM --> G3 --> G4 --> ESC
    end

    G2 -->|"Track 1: 実装指針出力"| BRIEF
    G2 -->|"Track 2: システム検証導出"| BB & SBTM
    ESC -.->|"流出分析・根拠更新・再承認"| G1
```

### 2.2 システム構成図（ランタイム・データ・3プラットフォーム境界）

```mermaid
flowchart LR
    subgraph AGENTS["3プラットフォーム Thin Plugins（MCP不使用・実ファイル生成）"]
        CC["Claude Code<br>skills/ + agents/ + PreToolUse Hook"]
        CDX["OpenAI Codex<br>skills/ + hooks/"]
        AGY["Google Antigravity<br>plugin.json + rules/AGENTS.md + skills/ + PreToolUse Hook"]
    end

    subgraph CLI_CORE["veridia（Node 24.15+（24 系）/26+・未圧縮の CLI コア JS のみ 1,000,000 bytes 未満をビルドで強制）"]
        CLI["veridia CLI (--json)<br>check / prove / evaluate-loop / review / decide / emit / impact"]
        SOLVER["Z3 短命隔離プロセス<br>OS native → workspace WASM → 検証済みキャッシュ"]
        SQLITE[".veridia/index.sqlite (gitignore)<br>node:sqlite 派生検索キャッシュ (WAL + busy_timeout)"]
        UI["veridia ui（明示起動ローカルWeb UI）<br>& veridia report --static（CI PRプレビュー出力）"]
    end

    subgraph REPO["チーム Git リポジトリ（qa/）& 外部証跡ストレージ"]
        T1["Tier 1: 人間の判断正本（極小・高凝集）<br>project.yaml / features/*.yaml / decisions/*<br>incompleteness/* / questions/* / defects/* / exploratory/*.md"]
        T2["Tier 2: generated/（機能 ID 単位）<br>proofs/・briefs/・specs/"]
        RUNS["マイルストーン封印ラン: qa/runs/RUN-*/ (summary + manifest.sha256)<br>※大容量動画・トレースは S3/R2/CI Artifacts URI+SHA256 参照"]
    end

    CC & CDX & AGY --> CLI
    CLI --> SOLVER
    CLI <--> SQLITE
    CLI <--> T1 & T2 & RUNS
    UI <--> CLI
```

---

## 3. コア概念設計：「4ゲート × Assurance 2.0」価値判断モデル

国際標準（ISO/IEC/IEEE 29119-2、ISTQB CTAL-TM v3.0）と学術知見（Staats オラクル理論、Rushby & Goodenough の Assurance 2.0 / Defeaters、Chillarege の ODC）を統合し、以下の4ゲートで品質プロセスと価値判断を統括する。

| ゲート | タイミング | 人間が決裁する価値判断（Tier 1） | 機械（Z3 / CLI / Red-Team）が事前提供する判断材料 |
|---|---|---|---|
| **Gate 1** 計画 | 設計前 | 価値、EXIT 基準、リスク、検証配分、保証方針、見送りと安全網 | 形式化対象 ID・方針と plan の質問・台帳、必要な監査を検査。設計や証明は求めない |
| **Gate 2** 設計 | 設計完了時 | 原要求との対応、未記載の仮定、反例、Defeater と受容 | 対象ごとの検算、全 scope の質問・台帳、監査、前提決裁を照合 |
| **Gate 3**<br>モニタリング＆動的制御 | **実行中の異常発火時のみ**<br>*(平常時は停止しない)* | 実行継続・スコープ変更・探索チャーター追加・上流差し戻し・環境中断のいずれかを判断 | **自動発火トリガー**：①上流承認の失効、または実行中の `allowedEnvironments` 変更に伴う実行許可の再評価、②中断基準ヒット／`runner_infra` 連続障害、③リスク予測と乖離した欠陥集中、④`e2e.com` 回帰でのライブ LLM 自己修復（`modelCalls > 0`）発生 |
| **Gate 4**<br>完了・不完全さ受容・ODC評価 | 出荷・マイルストーン判定時 | 1. **不完全さ受容台帳（Accepted Incompleteness & Waivers）** と再評価期限（`revisitAt`）の合意<br>2. 出荷可否（`Go` / `Conditional-Go` / `No-Go`）の最終決裁<br>3. ODC 分析に基づく次サイクルへのプロセス改善判断 | ・構造化 `EXIT` 条件と実測メトリクスの機械突合<br>・`evidence-auditor` による高リスク Pass 実測証跡・SBTM デブリーフ監査<br>・自動合成された Assurance サマリーと ODC（`Source × Trigger`）集計表 |

### 3.1 保守肥大化防止（Anti-Bloat）と Shift-Right 流出還流ルール

4軸は独立に判定する。一括は全要求 Low かつ非 formal-critical に限る。Gate 2・一括では formal-critical または formal-z3-mr 利用時に証明、High の各要求に最低1件の Defeater と、その要求に紐づく全件の裁定を要する。独立監査は Gate 1 では formal-critical、Gate 2・一括では formal-critical、standard-e2e、Medium 以上の exploratory-first で必須。任意でも実施済みの監査の重大指摘を無視しない。

5×1 は最低 Medium（確率の根拠がなければ計画質問へ）、5×2 以上は High。手動引き下げは禁止。High を含む light-brief は拒否する。最高実効リスクが Medium で light-brief の場合に限り、対象要求・軽量化理由・見送り範囲・代替検証を計画に必須とする。この組み合わせで impact=5 の全要求 ID は `scope: plan` の承認済み・期限内の `INC-*`（代替安全網・`revisitAt` 付き）で明示的に覆う。要求未指定や一部だけでは不足。他の見送りの重要性は人間・監査者が判断し、重要なら同様に受容を記録する。5×1 は計画質問がなくても確率の根拠がなければ承認不可。

#35 では既存 5×1 の明示 Low を移行診断付きで拒否し、省略時は再計算する。正本を自動修正せず、`EXTRACTOR_VERSION` を更新して派生索引を再構築する。

- High の要求ごとに最低1件の Defeater を挙げ、紐づく全件を解消または期限内の承認済み台帳で受容する。Medium / Low だけの未裁定は警告。Gate 4 で出荷可否を改めて判断する。
- **本番／後工程流出バグの峻別還流（`veridia record-escape`）**: リリース後に不具合が見つかった際、エンジンは不完全さ受容台帳と自動照合し、以下の2つを明確に区別する。
  1. **受容済み不完全さ領域での発生**: 「既知のトレードオフの顕在化」として記録し、次サイクルで受容閾値を引き上げるかだけを判断する（プロセス失敗と混同しない）。
  2. **検証済み主張領域からの流出**　ODC の `Source × Trigger` と盲点を記録する。原要求を再確認し、必要な軸・Anchor・MR・探索方針等を直す。いずれの経路でも正本変更時は影響する検算・監査・決裁をやり直してから再生成する。

---

## 4. 標準テストプロセスと3つの設計モード

テスト計画・テスト分析・テスト設計はすべて `veridia` の共通上流フローに含まれ、仕様の性質に応じて3つの設計モードが同じトレーサビリティグラフ上で並走する。

### 4.1 エンドツーエンド標準フロー

1. **要求・仕様整理（＋既存システムの事実観察）**:
   要求（`REQ`）・仕様（`SPEC`）を構造化する。実装先行の既存システムで仕様が不明確な箇所は、合否判定権限を持たない中立スキル `observe-behavior` が実機の事実比較表を作成し、質問（`Q-*`）として人間の裁定を仰ぐ（現状実装の無批判な正解化＝循環オラクルを禁止）。
2. **リスク分析＆テスト計画（→ Gate 1）**:
   ISO/IEC 25010（機能適合性・セキュリティ・性能効率性・アクセシビリティ等）を含むリスクを評価し、Tailoring プロファイル・検証配分・S.M.A.R.T. 終了基準を定める。
3. **テスト分析（*What to test*）**:
   未記載の状態・権限・同時更新・期限などを洗い出す。隙間・衝突・空虚な前提は診断の意味で区別し、根拠のない補完を避けて質問する。
4. **テスト設計（*How to test* → Gate 2）**:
   以下の **3つの設計モード** を対象特性に応じて適用する。
   - **モードA `formal-z3-mr`**　料金・税・割引など、宣言した軸と前提に限って検算する。RBAC は固定ロール・操作・所有者の判定に限り、任意の継承は含めない。複合検索は単一要素の適合、件数・ページ境界まで。複数結果の順序・欠落・重複や更新中の整合性は別途検証する。
   - **モードB［構造モデルモード：`structured-model`］**: 画面遷移フローや多因子設定マトリクスに適用。状態遷移表・デシジョンテーブル・組合せモデルを宣言し、遷移パス／セル網羅ケースを機械導出する。状態遷移では #18 の 1-transition 網羅を用いる。複数往復の履歴に依存する挙動は開発層での Stateful MBT を推奨する。
   - **モードC［定性・探索モード：`exploratory-sbtm`］**: UX 操作感、レイアウト崩れ、実機OS割り込み、AI 応答の自然さ等に適用。SBTM チャーター（狙い・時間枠・FEW HICCUPPS 観点）と ISO 25010 非機能チェックリストを設計する。
5. **テスト実装（Dual-Track 分岐）**:
   - **Track 1（開発層への引き渡し）**　`emit` で共通ケースからシナリオ表とブリーフを出力する。確定した法則、境界、ルール到達代表点、受容した不完全さと、`@tanstack/oracles` の `oracleProperty` ひな形・`oracle-gaps` の重点項目や他言語向け PBT 指針を渡す。開発層がテストを実装・管理する。
   - **Track 2（システム検証テストウェア生成）**: `veridia` 直轄のブラックボックス検証として、API 契約テスト（`Vitest`）・Web E2E（`Playwright`）・モバイル/変動 UI E2E（`e2e.com`）・SBTM セッションシートを生成する。
   - Phase 2 の Track 2 では、実 API の単一リクエストの期待値照合に加え、同じ実行前提で複数のリクエストを比較する MR を Vitest で検証する。詳細なスキーマと実装方法は Phase 2 の仕様策定時に決める。
     - 検索では固定フィクスチャを用いる。権限と比較対象以外の条件をそろえ、`A`、`B`、`A OR B` の全ページを取得する。重複 ID を検査してから、OR の結果と和集合が ID 単位で一致すること、件数が包除原理 `|A ∪ B| = |A| + |B| − |A ∩ B|` を満たすことを確かめる。独立した Anchor も併用する。
     - データ変動や全件取得不能で比較の前提を確認できない場合は `blocked` とし、適用件数0件を Pass にしない。同じ前提で全件を取得し、そこで判明した重複・欠落・余分な結果は失敗とする。
6. **テスト実行・モニタリング制御（Gate 3）・完了判定（→ Gate 4）**:
   事前環境検査（`veridia preflight`）→ 自動実行結果 JSON 取込（`veridia ingest`）＆リアルタイム探索記録＋ログ機密サニタイズ（`veridia sanitize-log`）→ 欠陥9状態管理 → マイルストーン封印（`veridia seal-run`）→ Gate 4 出荷決裁・レポート出力。

---

## 5. データアーキテクチャ・宣言的 Z3 スキーマ・チーム運用設計

### 5.1 リポジトリ内の成果物ディレクトリ構造（`qa/` — Tier 1 / Tier 2 分離）

```text
<target-project>/
├─ .gitattributes                         # qa/generated/** linguist-generated=true（PR自動折りたたみ）
├─ .github/CODEOWNERS                     # 決裁とその根拠・運用設定を保護
├─ .veridia/                              # ★ gitignore 対象（ローカル派生キャッシュ）
│  └─ index.sqlite                        # node:sqlite 自動同期RDB（WAL + busy_timeout=5000）
└─ qa/
   ├─ project.yaml                        # Tier 1: schemaVersion, 価値プロファイル, 許可環境, 共通前提, EXIT定義
   ├─ features/                           # Tier 1: 機能／モジュール単位の凝集ファイル（並列開発の競合を減らす）
   │  ├─ billing-coupon.yaml              # watchPaths, REQ/SPEC, RISK配分, 宣言的Z3モデル(Anchor/MR), Defeater
   │  └─ rbac-document.yaml
   ├─ exploratory/                        # Tier 1: 探索チャーターのみ
   │  └─ SES-rbac-01.md
   ├─ questions/                          # Tier 1: 1件1ファイル分割（同時起票の競合を減らし、同一質問の回答競合を検出）
   │  └─ Q-a8f3c1.yaml
   ├─ defects/                            # Tier 1: 1件1ファイル分割（9状態 + Severity/Priority + ODC Source/Trigger）
   │  └─ BUG-d41e9b.yaml
   ├─ incompleteness/                     # Tier 1: 不完全さ受容・Waiver台帳（revisitAt 期限・代替安全網必須）
   │  └─ INC-72b0e4.yaml
   ├─ decisions/                          # Tier 1: Gate 1〜4 決裁記録（対象ファイルSHA-256ハッシュ + CODEOWNERS保護）
   │  └─ GATE2-<uniqueId>.yaml            # 決裁ごとに一意
   ├─ runs/                               # Phase 2: マイルストーン封印ラン
   │  └─ RUN-20261227-150000-f91a/
   │     ├─ summary.json                  # CanonicalResult 集計 (envKey, executionMode, modelCalls 含む)
   │     ├─ run-info.json                 # git commit, veridia version, modelId(不明時unknown), environment
   │     └─ manifest.sha256               # 封印ハッシュ（大容量動画・トレースは外部URI + SHA256を記録）
   └─ generated/                          # ★ Tier 2: 機械導出レイヤ（人間編集禁止・いつでも再生成可能）
      ├─ proofs/<featureId>.proof.json    # 必須結果・保証方針・境界導出
      ├─ briefs/<featureId>.brief.md      # Shift-Left ブリーフ
      └─ specs/<featureId>.scenarios.md   # 自然言語シナリオ表
```

`qa/exploratory/*.md` は既存チャーターの互換パス。SBTM 探索実行記録は Phase 2 で別ディレクトリに分け、名称はその時点で決める。Sealed Run は別の成果物で、Phase 2 に `qa/runs/RUN-*/` の2階層へ対応し、レイアウト・走査・索引・属性（qa 基準の `/runs/** -text`）を移行する。

利用側の `.github/CODEOWNERS` で `/qa/features/**`、`/qa/questions/**`、`/qa/exploratory/**`、`/qa/project.yaml`、`/qa/incompleteness/**`、`/qa/decisions/**` を保護し、所有者定義・検証 CI 自体にも保護を設定する。ブランチ規則で承認を必須にし、変更後の古い承認を取り消す。個人・ローカルでは自己記録と本人性の限界を示す。権限者1名の場合も PR 作成者の自己承認には頼れない。同一行に複数所有者を置くといずれかの承認で足りるため、PO と QA の双方が必要なら別々に強制する。PR 承認と Gate 決裁は別々に必要。

`answer` と `decide`（差し戻しを含む）は呼出側が書込前に発行・保持する `--operation-id <id>` を必須とする。同一 ID・同内容は既確定結果を返し、異内容は拒否する。決裁は一意名で追記。回答は初回のみ未回答を条件とし、再裁定には `--expected-answer-hash <hash>` で直前の `answerHash` を指定する。スキル経由ではスキルが操作 ID を発行・保持する。比較から置換まで排他し、操作 ID・内容と結果の履歴を正本に残す。再送で後続の判断を巻き戻さない。正本確定と SQLite 同期の成否を分け、出力失敗・中断後も同じ ID で復旧する。

`review` は対象の回答済み `Q-*` ごとに、`answer` は回答した質問について、現在の `answerHash` を通常表示と `--json` の両方で返す。承認用 `reviewHash` を発行できなくても、読めた回答の版は表示する。再送時は既確定の操作結果と現在版を区別する。

`answerHash` は `["answer-v1", id, answer, rationale, decidedBy, answeredAt, operationId]` をこの順で `JSON.stringify` した UTF-8 バイト列の SHA-256（小文字16進）。`id` は質問 ID。旧形式の回答は操作 ID の位置を `null` として読み取り、初回再裁定時に旧回答と版を同じ質問の履歴へ保存する。新規回答・再裁定は必ず操作 ID を含め、同文に戻っても過去の版を受理しない。

### 5.2 Tier 1 機能ファイル＆宣言的形式ルール AST の具体イメージ（`qa/features/billing-coupon.yaml`）

以下は #12 以降の提案構文を使った未承認の例。現行の入力例や正常系フィクスチャには使わない。`RISK-SPEC-bill-01` は要求 ID から導出する。

```yaml
schemaVersion: 1
featureId: FEAT-billing-coupon
title: カート割引クーポン・送料計算
watchPaths:
  - "src/billing/**"
  - "src/api/checkout/**"
tailoring: formal-critical

requirements:
  - id: SPEC-bill-01
    summary: 送料判定と割引の順序を確認する
    source: { ref: "料金要件", version: "1", text: "小計5,000円以上で送料無料、通常送料500円" }
    risk:
      impact: 5          # 金額誤請求（価値ルーブリック最上位）
      probability: 3
      level: High        # impact==5 && prob>=2 安全弁により High 確定
    allocation:
      formalZ3Mr: true
      shiftLeftTarget: tanstack-oracles
      systemVerification: [vitest-contract, playwright]

designModes:
  - mode: formal-z3-mr
    id: MODEL-bill-01
    risks: [RISK-SPEC-bill-01]
    requirements: [SPEC-bill-01]
formalModel:
  variables:
    subtotal: { type: Int, min: 1, max: 10000000 }
    discountRate: { type: Int, min: 0, max: 100 }
  helpers:
    discounted: # 残額切り捨ては解釈。未裁定
      args: [s, r]
      expr: { op: div, args: [{ op: "*", args: [s, { op: "-", args: [100, r] }] }, 100] }
  functions:
    payableTotal:
      args: [subtotal, discountRate]
      returns: Int
      requirements: [SPEC-bill-01]
      rules:
        - id: RULE-free-ship
          when: { op: ">=", args: [{ call: discounted, args: [subtotal, discountRate] }, 5000] }
          then: { call: discounted, args: [subtotal, discountRate] }
        - id: RULE-paid-ship
          when: { op: "<", args: [{ call: discounted, args: [subtotal, discountRate] }, 5000] }
          then: { op: "+", args: [{ call: discounted, args: [subtotal, discountRate] }, 500] }
  anchors:
    - { id: ANC-01, function: payableTotal, input: [4999, 0], expected: 5499 }
    - { id: ANC-02, function: payableTotal, input: [5000, 0], expected: 5000 }
    - { id: ANC-03, function: payableTotal, input: [5000, 100], expected: 500 } # 仮定
  metamorphicRelations:
    - id: MR-no-coupon-penalty
      forall: { s: subtotal, r1: discountRate, r2: discountRate }
      where: { op: "<", args: [r1, r2] }
      assert:
        op: "<="
        args:
          - { call: payableTotal, args: [s, r2] }
          - { call: payableTotal, args: [s, r1] }
defeaters:
  - id: DEF-bill-01
    requirements: [SPEC-bill-01]
    doubt: "割引率と支払額の単調性を満たしても、未裁定の端数処理で1円多く請求していないか"
    # 未裁定。解消時に resolution とその根拠 rationale を併記する。
```

5,000円で割引率を 0% から 5% に変えると、支払額は 5,000円から 4,750 + 500 = 5,250円に増える。違反探索が SAT となる `mr_violation` の反例である。どの規則を変えるかは人間が裁定する。

`DEF-bill-01` はこの逆転を解消しても残る疑問である。101円の5%引きで生じる595円と596円の差は、単調性だけでは裁定できない。

#### 形式化の対象と演算

`requirements[]` の出典・版・原文は既存データを読める任意項目。Tier 1 に記録した内容の追加・変更・削除を追跡し、外部取得は行わない。`formal-z3-mr` 対象要求だけは追跡不足なら承認用ハッシュを発行しない。非形式要求は記載分を表示・束縛し、欠落は注意に留める。混在時も要求単位で判定する。light-brief でも形式化した要求は例外にしない。

Gate 1 は `allocation.formalZ3Mr: true` の要求と計画上のモデル・対象関数 ID から形式化範囲を確定する。出典・版・原文または対象別方針が欠ければ light-brief でも承認不可。formal-critical の対象未指定も拒否する。設計未完成だけでは拒否しない。Gate 2・一括では実モデルとの過不足を検出し、設計での追加も計画へ戻す。

要求ごとに `allocation.formalZ3Mr`、`designModes[].requirements`、`formalModel` の対象と実際のルール・検査を照合する。原文・回答 ID とルール、Anchor、MR を双方向に追え、明言と解釈を区別できるようにする。未配分・孤立・過大な保証表示を検出し、非形式部分は見送り理由と代替経路（構造・探索・開発層など）を示す。全要求の形式化は強制しない。

整数リテラルは安全整数、中間値は任意精度、安全域外の結果は正規化した十進文字列で交換する。SMT-LIB の Euclidean `div` / `mod`（−3 と 2 なら商 −2、余り 1）を使う。定数ゼロは起動前、動的なゼロは前提と分岐・呼出経路を満たす到達可能な箇所で拒否する。`forall` の別名は型付き軸を参照し、各入力に範囲と前提を継承する。ヘルパーと仕様関数の全呼出グラフで自己再帰・相互循環を起動前に拒否し、純粋な式だけを扱う。ルールは順不同で、重複成立は同じ出力の場合だけ許す。

Anchor と MR は各1件以上、上限なし。目安と正常系フィクスチャは Anchor 2〜3点・MR 3〜5本。2点未満または3本未満では `review` と `redteam-auditor` が不足の理由と残るリスクを明示確認し、目安未満だけで失格にしない。

#### 必須検算と任意診断

標準の必須8種は `syntax_or_type_error`、`vacuous_domain`、`coverage_gap`、`rule_conflict`、`anchor_mismatch`、`vacuous_mr`、`mr_violation`、`dead_rule`。各 MR の `where` と各入力の前提を同時に満たす組がなければ `vacuous_mr`。違反探索が UNSAT でも空虚な成功を認めない。領域・条件・到達性の存在検査は SAT が正常、反例探索は SAT が欠陥。生の SAT / UNSAT を一律の合否にしない。

`syntax_or_type_error` の静的検査は位置・理由のみ。動的な `div` / `mod` のゼロ分母は同分類の定義域検査として、式 ID ごとに前提・分岐・呼出経路下の到達性を Z3 で調べる。到達時は経路・入力・分母値0の反例を付け、違反または未証明なら `complete` にしない。到達不能は許す。

`non_unique` は `required` の対象だけ9種目に含める。正本と承認対象の方針から検査種別ごとの期待対象（REQ / SPEC・関数・ルールと組・Anchor・MR・動的分母の式と呼出箇所の ID）を再導出し、`executedChecks` と対象別結果の完全一致を照合する。欠落・余分・重複・誤対応・違反・unknown・timeout・実行異常は `complete` にしない。未証明を仕様違反や成功に読み替えない。

MR の `where` からも仕様関数を直接またはヘルパー経由で呼べる。`non_unique` では各候補の関数解釈で、各 MR の `where` と各入力の前提を同時に満たす組が少なくとも1組必要。この条件を満たさない候補を解に数えず、成立性が未証明なら一意と判定しない。

`non_unique` はルール本体を使わず、対象に関係する未確定の仕様関数群を独立に2組用意する。組間で解釈を共有せず、各組に前提・全 Anchor・全 MR を課し、有効な同一入力で対象関数の出力が異なる解の対を探す。SAT なら具体例を示す。UNSAT で一意といえるのは解の存在も確認できた場合だけ。候補対でも全域で制約を満たし差があれば非一意の証拠になる。候補切れや仕様変異の生存ゼロは、有限全数検査または健全な証明がない限り未証明とする。一意でも業務上の正しさは保証しない。

AI が提案し、人間が Gate 1（一括時はその計画部分）で形式モデルごとに `required` / `diagnostic` を明示承認する。必要なら要求・対象関数まで指定する。判断基準は独立した Anchor と MR だけで出力を一意に特定する必要性。High や formal-critical から自動選択しない。未指定は承認不可。降格には理由・失う保証・代替検証を記録し、Gate 1 を再承認する。

Gate 1・一括の承認記録に対象 ID と方針の対応を保存する。直前の適用方針と比較し、改名・分割・削除や履歴不足で対応不能なら明示的に再評価する。保証を外す場合も降格と同じ根拠と再承認を要する。

通常の `prove` は #8 の寿命上限内で機能ごとに短命プロセス1回。純粋検査後、必須検算の全件を先に実行し、確定可能なら `checkpoint()` を1回だけ呼ぶ。事前の unknown などで確定できないときは呼ばない。確定は合格を意味しない。合格時だけ残り時間を `after_checkpoint` の境界導出に充てる。確定結果は `result.committed` のみを採用し、`termination_unconfirmed` なら破棄する。終了確認済みで境界だけが時間切れなら必須結果を維持し、境界は `incomplete` とする。

`prove --diagnostics-only` は #8 の `runQueryBatch` が返す `BatchRunResult` を使って別予算で実行する。仕様変異テストも任意診断に限る。任意診断では必須検算の再実行・`checkpoint()`・境界導出・`proof.json` 更新を禁止する。結果はオンデマンド出力のみ。任意診断について公開 `proof.json` に置くのは保証方針だけで、実行有無・成否・結果を含めず、ダイジェスト・完全性・承認・emit を変えない。業務上の曖昧さが判明した場合は別途 `Q-*` として記録し、未解決なら承認を止める。

各条件で他軸を固定し、条件が反転する最短距離を `d_cond`、さらに出力が異なるものを `d_out` とする。`d_out` が1なら `derived_adjacent`、有限で1より大きければ `derived_non_adjacent`（より近い同出力ペアがあっても同じ）。異出力ペアが存在しないと証明でき、条件反転があれば `condition_flip_same_output`、条件反転もなければ `proven_no_single_axis_pair`。必要な存在・不存在・最小性が未確定なら `incomplete`。同距離なら変化軸の宣言順、固定軸の値の組（宣言順に辞書式比較）、変化軸の小さい側、大きい側の順で決める。値は整数昇順、`false` → `true`、列挙の宣言順で比較する。探索方式は固定しない。

必須検算が `complete` なら境界だけが `incomplete` でも設計承認は可能だが、`emit` は不可。再 `prove` で境界が完成して証明識別値が変われば、Gate 2 または一括の再レビュー・再承認後に出力する。

#### 承認前の照合

[Step 1 の料金スパイク](https://github.com/rymetry/veridia/issues/4#issuecomment-8246813863) ではネイティブと WASM の意味分類が全178試行で一致した。自由探索で得る反例の具体値は異なり得る。macOS での固定条件（5回、起動から終了まで）の中央値は 46.8 ms と 707.9 ms で、特に WASM の起動コストを見込む。条件④・⑦の汎用2関数の直接探索は 2.5 秒で時間切れになった。これらは性能保証や製品の時間制限ではない。

101円を5%引きすると残額は95.95円。送料500円込みで、残額切り捨てなら595円、切り上げなら596円（差額1円）。割引額の切り捨てでも596円になる。根拠のない丸めを強い MR と Anchor にも入れると、一意性を含めて通過した。人間も出力単独では見逃し、計算過程・仮定・別解差額・原要求の未記載を並べて初めて検出した。盲検での検出率は未測定。正しい丸めは未裁定として質問へ戻す。

`veridia review <featureId> --gate <gate1|gate2|gate1+2> [--audit-summary <json-or-file>] [--json]` は正本と判断に必要な証明・対象コードを読み取り、SQLite・証明・決裁を更新しない。対象要求・原文・版・人間の回答と根拠・明記か解釈か・ルール／Anchor／MR の対応、計画・リスク・保証範囲外・未裁定・期限・反例・前回との差を示す。旧内容を復元できなければ比較不能と表示し、ハッシュから差分を推測しない。

#12 の評価器を接続後は AST の展開、中間値、端数の発生箇所、丸めの対象・順序・方向、記録済み仮定・別解と差額、原要求に未記載と指摘された点を並べる。未記録・未確認も区別する。CLI は記録と計算を決定論的に提示する。#20 のスキルが原文の未記載点を抽出し、`redteam-auditor` はモデルを見る前に別コンテキストで独立期待値と曖昧点を作り、その後に突合する。

`DecisionAudit` は既存の4項目（`role`、`iterationCount`、`inputHashes`、`unresolvedFindings`）だけの記録も読み取れるようにし、独立期待値とその根拠・不一致・未確認事項を任意項目として追加する。#20 の監査ではこれらを記録する。`review` は監査要約の全内容を表示して `reviewHash` に含め、`decide` は照合した要約を決裁に保存する。指摘件数が同じでも期待値や根拠が変われば、旧ハッシュでは承認できない。

承認用 `reviewHash` は版・機能・Gate・現在の入力集合と値・配分・保証方針・前提決裁・証明識別値・監査要約・提示した判断材料に束縛する。#37 と #38 で証明識別欄を予約し、不要・未接続・不完全・有効を区別する。`decide` は `--outcome approved` のときだけ `--review-hash` を必須とし、同じ監査入力で書込直前に再計算して照合する。不一致・競合はファイルも DB も変更せず拒否する。`rejected` は省略可。ハッシュは本人性・熟読の証明にはならない。

#### コードの確認基準点

Gate 2・一括の `review`、承認時の `decide`、`drift-check` は、旧・新 `watchPaths` の和集合を使う。旧は前回の Gate 2・一括承認時の定義（失効後も参照）、新は現在の定義。`qa/` と `.veridia/` 配下は広いグロブに一致してもコード監視から除外する。正本・証明の検査は別に行う。

前回の Gate 2・一括承認がない場合、Git の作業ツリー検査なら `HEAD`、範囲検査なら `base` から旧定義を読む。新設機能や初回コミット前の作業ツリー（unborn `HEAD`）なら旧範囲は空とし、現在のコードで初回レビューを行う。初回コミット前でも Git 保存形式を使う。

非 Git と確認できたローカル環境ではパスと生バイトを比較し、初回だけ旧範囲を空とする。以後は保存済みの旧定義を使う。上位ディレクトリも含めて Git の有無を調べる。Git の照会失敗や旧範囲の不明は判定不能とし、非 Git や新設として扱わない。

Git 管理下の監視コードはパスと Git 保存形式の内容で比較する。作業ツリーではパス別の属性と `core.autocrlf` に従い現在の内容を Git が格納するバイト列に変換し、その結果を使う。Git ツリーでは blob を無変換で読む。インデックスの内容で代用せず、バイナリや `-text` まで一律に改行変換しない。外部フィルターなどで安全に再現できない場合は判定不能とし、承認用ハッシュを発行せず承認も通さない。`qa/` の生バイト保護は維持する。

`review` は旧・新両パターンと一致ファイルのスナップショット識別値を表示し、`reviewHash` に含める。`decide` は承認直前に再計算し、一致した両パターンと識別値を決裁基準点に保存する。`drift-check` は保存した両パターンで基準点と比較し、縮小で外れたパスの再変更も検出する。コードだけの変更では公開証明を失効させない。

比較方式（Git 保存形式 / 非 Git の生バイト）も表示し、`reviewHash` と決裁基準点に含める。方式が変わった場合は旧基準点を流用せず、現在の方式で再レビュー・再決裁を求める。

協調する書込は、関連正本・前提決裁・証明の再読込から決裁確定まで共通の排他範囲に置く。単一ファイルの rename だけに頼らない。外部編集は直前に再検査し、検査後の変更は次の鮮度・ドリフト検査で検出する。外部プロセスとの原子性は保証しない。

### 5.3 鮮度管理（`stale` 自動伝播）と 4層マルチポイント風化防止

Gate 1 は機能パスと計画部分（版・ID・題名・watchPaths・Tailoring・要求・出典・配分・保証方針・軽量化判断）の正規化 JSON、関連する plan の Q / INC の生バイトを束縛。書式だけの変更や設計追記では失効しない。Gate 2・一括・公開証明は機能ファイル全体、関連する全 scope の Q / INC と外部チャーターをパスと生バイトの SHA-256 で束縛する。決裁自身は除く。関連ファイルの追加・削除・改名・1文字変更で当該対象の公開証明・監査・決裁・生成物を失効させる。無関係な機能には波及させない。

`qa/project.yaml` はセクションごとの正規化ハッシュを使う。`schemaVersion` は解釈に依存する全成果物、`valueProfile` は Gate 1 と関連判断、`commonAssumptions` は計画・関連証明・監査・決裁・生成物、`exitCriteria` は Gate 1 と Gate 4 に束縛し、前提承認の失効を後段へ伝播する。`allowedEnvironments` は実行層で許可・環境承認・実行証跡を再評価し、実行中は Gate 3 へ。環境だけの変更で上流を失効させない。前提承認と実行許可が有効になるまで Gate 4 は通さない。

公開証明は形式版・検算意味論版・コンパイラ版・方針・対象集合・入力ハッシュ・決定論的な結果を保持する。証人選択も固定し、自己ダイジェスト欄を除く内容を検査し、決裁に証明識別値を束縛する。実行環境・ソルバの由来と版・設定・時間は証明の外で記録する。ダイジェストだけでは作成者や再計算の正当性を保証できない。重要な検収では信頼する固定版 CLI とソルバで正本から再検算し照合する。内部の数学的計算の再利用は将来の最適化に限り、公開証明の鮮度を緩めない。

#### 承認後の共通ケースと出力（Dual-Emit）

Phase 1 では有効な Gate 2 または一括承認を確認した `emit` が、内部の共通ケースから `scenarios.md` と `brief.md` を生成する。ブリーフに示す入力・期待値やコード例も同じケースに従う。未承認時や違反時にも保存される `proof.json` を開発テストの直接入力にしない。

形式モデルの `CASE-*` ごとに対象モデル・関数、型付き入力、期待出力、適用前提、要求 ID、該当ルール ID、由来（`anchor` / `boundary` / `rule_representative`）を保持する。同じモデル・関数・前提・入力・期待出力のケースはまとめ、由来・要求・該当ルールをすべて残す。ID と並び順は出力先に依存しない。

形式モデルでは承認済み Anchor と境界ペアの両端を優先する。各入力で成立する全ルールを数え、まだ覆われていない到達可能なルールだけを宣言順に補う。1点で複数のルールを覆えば重ねて補わない。

各ルールの到達性検査（#13）で確定した証人（条件を満たす具体入力）のうち、承認対象の証明から再現できるものを使う。候補が複数なら軸の宣言順で辞書式最小を選ぶ（整数昇順、`false` → `true`、列挙は宣言順）。ソルバが偶然最初に返した解には依存しない。前提と `when` を再確認し、承認済みの仕様ルールから #12 の評価器で期待出力を計算する。

`x, y ∈ {0,1,2}`、前提 `x = y`、各点に1ルール、整数出力、Anchor `(0,0) → 0` と `(2,2) → 2`、`x` に関する狭義単調 MR の例では、単一軸の境界ペアは0件でも全ルールに到達できる。`proven_no_single_axis_pair` を維持し、`(1,1) → 1` だけを代表点として補う。

代表点の補完は #15 で境界導出後の純粋な処理として定義し、#17 の `emit` で使う。必須8検算・方針別の一意性・境界の5分類から分離し、ソルバへの追加問い合わせや `checkpoint()` の再実行は行わない。代表点を確定できなければ未導出のルール ID と理由を示す。代表点の未導出だけでは承認や `emit` を止めない。境界の `incomplete` は引き続き `emit` を拒否する。代表点の補完結果や処理時間で `proof.json` や証明識別値を変えない。

代表点が示すのは仕様ルールに到達する入力例であり、実装の分岐網羅や業務上の正しさは保証しない。

Phase 1 の `emit` は明示した `--target`（`tanstack-oracles` / `fast-check` / `markdown`）を優先する。省略時は要求別の `allocation.shiftLeftTarget` が全件未指定なら `markdown`、指定が対応済み1種類だけならその値を使う。複数種類または未対応値（`hypothesis` 等）が1件でもあれば、出力や DB を変更せず、対応するターゲットの明示指定を求める。要求を除外したり正本を書き換えたりしない。

ブリーフとシナリオ表は入力・承認・証明識別値・`featureId`・対象要求集合・実効出力ターゲット・生成規則版から共通の生成単位 ID を導出し、各内容のダイジェストを付ける。`check` / `pr-check` は期待 ID を再導出し、欠落・混在・旧世代・手編集を拒否する。

旧世代とは、記録された実効ターゲットに対し、現行の入力・承認・証明識別値・生成規則版から再計算した生成単位 ID が一致しないものをいう。別ターゲットへ再生成後も、以前の対応ターゲットの2件がそろい、現行の根拠で ID と各内容が一致すれば有効とする。

正本・決裁・必要な証明と境界が有効なら、同一機能の出力先 Markdown 2件の不整合は通常の再 `emit` で復旧する。上書き対象を示し、手編集分は失われることを明示する。`ArtifactStore` の原子性は1ファイル単位。証明改変は再 `prove` と必要な再承認で復旧する。

#### 決裁の有効性とドリフト検査

新規・保存済み決裁に同じ条件を適用する。個別 Gate 2 は最新の有効な Gate 1 の ID に束縛する。差し戻しで過去の承認を復活させず、誤削除は復元する。歴史上の失効だけで新しい有効承認を拒否しない。一括から個別 Gate 2 承認へ移るには、一括より後の新しい個別 `GATE1-*` 承認が必要。`GATE12-*` の直接参照も一括以前の承認の再利用も認めない。差し戻しは可能で、同刻の相反は再決裁とする。

`drift-check` の `<30ms` は固定した10〜20機能・変更なし・温キャッシュでの目標。索引同期と判定を含め、起動込みと処理本体、初回・再構築を分け、OS・Node・件数・試行数・中央値・遅い側を記録する。安全な読み取りと排他を維持する。Phase 2 の `<20ms` は非 Node・未導入リポジトリでのオフライン Hook の起動から早期終了までの別目標。
**4層の風化防止**

コードの確認基準点と同じ範囲・保存形式で照合し、旧パターンや基準点が不明なら再確認を求める。台帳は proposed / approved の期限到来を検知し、closed は除く。

   - **① エージェント**　Phase 1 は開始時・PR 前に手順で検査し、Phase 2 にプラグインの Hook で自動化する。
   - **② ローカル Git**　Phase 1 に `init --git-hooks` で任意導入し、`pre-push` で送信ツリーを検査する。
   - **③ CLI と UI**　Phase 1 は `status` で表示し、Phase 3 で `ui` 起動時に表示する。
   - **④ リモート CI**　Phase 1 で `pr-check` が判定・要約を出力。CI への組込み・投稿・マージ制御は利用側が設定する。

---

## 6. 7スキル・4ロールと二段自己検証ループ

### 6.1 配布するスキルとロールの最終構成

Phase 1 は上流の3スキル（統括・計画・モデル作成）、2ロール（中立観察・独立監査）、開発層連携ガイド、共通規則の7資産に限る。Phase 2 に次の構成へ広げる。

| 種別 | 名称 | 責務と権限境界 |
|---|---|---|
| **進行統括 (1)** | `veridia-manager` | 全体状況（`veridia status`）把握、Tailoring 提案、異常時の Gate 3 発火と誘導 |
| **作成・実行・保守スキル (6)** | `frame-risk-and-plan` | 要求/仕様整理、価値プロファイル設定、リスク評価、Tailoring、計画策定（→ Gate 1） |
| | `model-and-prove` | 設計3モード、検算、原要求と解釈の対照、質問と review の準備 |
| | `emit-and-automate` | Shift-Left ブリーフ出力（`@tanstack/oracles` 等対応）＋契約API / Playwright / `e2e.com` テスト生成 |
| | `execute-and-explore` | preflight・結果取込・SBTM 各周の記録をチャーターと分けて管理 |
| | `evaluate-release` | `EXIT` 突合、不完全さ受容/Waiver 整理、`seal-run`、ODC 分析、出荷判定準備（→ Gate 4） |
| | `evolve-and-triage` | ドリフト・impact・流出分析、必要な再承認と再生成 |
| **中立観察ロール (1)** | `observe-behavior` | **【循環オラクル隔離】** 既存システムの事実挙動のみを非合否の比較表として観察記録する（期待値・Anchor/MR の確定や Pass/Fail 判定を厳禁とする専用ロール） |
| **独立監査 (3)** | `redteam-auditor` | Gate 1 のリスク見落とし・過小な Tailoring を監査。別コンテキストで原文から期待値と不明点を先に記録し、モデル・根拠・Defeater を突合 |
| | `script-auditor` | **別コンテキスト起動**：テストコードの循環オラクル、`e2e.com` の `agent.assert()` 混入、複数操作丸投げ `agent.act()`、境界弁別力のない弱い `expect()` を監査する |
| | `evidence-auditor` | **別コンテキスト起動**：Gate 4 前に高リスク Pass の実測値証跡、SBTM 時間枠 50% 未満完了時の根拠記載（手抜き防止）、機密混入有無を監査する |

### 6.2 最大3回の「二段自己検証・反復改善ループ」プロトコル

`veridia evaluate-loop --input <file-or-stdin> [--json]` は上から最初に該当した行を採用し、副次的な診断も残す。`proofRequired` と `auditRequired` は共通判定で生成する。履歴は呼出側が管理し、`decide` は正本から再判定する。

| 優先 | 条件 | 結果 |
|---|---|---|
| 1 | 不正な型・回数・段階・リセット状態など | 入力エラー。判定しない |
| 2 | 必須検算の timeout / unknown / error、終了未確認 | `stop_solver_error` |
| 3 | `interpretationConflict`（P0/P1 がゼロでも） | `escalate_with_both_views` |
| 4 | 原文で解消できない仕様欠陥・曖昧さ、または根拠のない修正が1件以上 | 初回でも `stop_spec_fabrication_breaker`。質問へ |
| 5 | 修正対象があり、すべて構文・型のみか、REQ / SPEC ID と原文抜粋に基づく翻訳修正 | 内側1・2回目は `retry_inner`、3回目は `stop_inner_limit_exceeded` |
| 6 | 必須証明が欠落・部分的・失効・対象不一致 | `stop_incomplete_verification` |
| 7 | 必須監査（指摘後の再監査を含む）が未実施・失効 | 外側完了が3回未満なら `proceed_to_outer_audit`、3回なら `escalate_with_both_views` |
| 8 | 実施した監査（任意を含む）に未解決 P0/P1 | 外側1・2回目は `retry_after_outer_audit` で内側を1へ、3回目は `escalate_with_both_views` |
| 9 | その他（軽微指摘だけの場合を含む） | `ready_for_human_gate`。提出可能、承認は別途必要 |

`vacuous_mr` や必須の `non_unique` も第4・5行で扱う。不要な証明・監査の欠落、任意診断のタイムアウトや境界だけの未完了は停止理由にしない。

`governance.ts` の `requiresProof` / `requiresAudit` と同じ規則で対象・Gate から要否を導出し、入力の自己申告と不一致なら第1行。任意監査でも重大指摘後は外側回数と未解決指摘を引き継ぎ、内側再検算後に再監査を要する。動的ゼロ除算は単純な構文修正に含めず、原文根拠付きの翻訳修正だけを第5行へ送る。

---

## 7. モノレポ構成・CLI・安全ガードレール仕様

### 7.1 `veridia` 開発モノレポ構成（`rymetry/repo-template` 準拠）

開発ワークスペース用資産（`.agents/` 等）と、ユーザーへ配布するパッケージ／3プラットフォーム Thin Plugins（`plugins/*/`）を厳格に分離する。

```text
veridia/
├─ .agents/ & .claude/ & .codex/        # ★ veridia 開発専用（repo-template 安全 Hooks + 開発3スキル・配布除外）
├─ .github/
│  ├─ workflows/                        # ci.yml・dependabot-auto-merge.yml。release.yml は将来構成
│  └─ scripts/{setup-repo,sync-skills}.sh
├─ docs/
│  ├─ plans/2026-12-27-veridia-architecture-and-plan.md  # 本マスター計画書
│  └─ architecture/overview.md          # 層境界・依存方向・禁止ルール定義
├─ core-assets/                         # ★ Thin Plugins の単一ソース（7スキル・4ロール・3ガイド・ルール）
│  ├─ skills/                           # 7スキル（統括1 + 作成保守6）
│  ├─ agents/                           # 4独立ロール（observe-behavior + 敵対的チェッカー3種）
│  ├─ guides/                           # オンデマンド参照ガイド（tanstack-oracles.md / playwright.md / e2e-mobile-safety.md）
│  └─ rules/base-rules.md               # 常時ルール（本番保護・仕様捏造禁止・循環オラクル禁止）
├─ packages/
│  ├─ schema/                           # Zod スキーマ群（Tier 1 YAML, 宣言的式AST, CanonicalResult, ODC, 9状態Bug）
│  ├─ formal/                           # 式AST → SMT-LIB2 コンパイラ & 短命サブプロセス Z3 ランナー（native z3 / z3-solver）
│  ├─ core/                             # ArtifactStore, node:sqlite インデックス, トレーサビリティ, Dual-Emit, IngestAdapter, 監査器
│  ├─ ui/                               # veridia ui フロントエンド SPA & 静的 PR プレビューバンドラ
│  ├─ cli/                              # 単一 CLI エントリ & 3プラットフォーム PreToolUse Hook アダプター
│  └─ plugin-builder/                   # Claude Code / Codex / Antigravity 用 Thin Plugin ビルド & 厳格スキーマ検証
├─ plugins/                             # 自動生成される3プラットフォーム配布プラグイン（MCP定義なし・軽量コア同梱）
│  ├─ claude-code/
│  ├─ codex/
│  └─ antigravity/
├─ pnpm-workspace.yaml
└─ package.json                         # pnpm@12.31.0, Node ^24.15.0 || >=26.0.0 (dev: Node 24), Vitest, @mizchi/mutator, esbuild
```

### 7.2 単一 CLI コマンド体系（全コマンド `--json` 構造化出力対応）

- **初期化・環境**: `veridia init [--git-hooks]` / `veridia setup-solver` / `veridia status`
- **検査**　`veridia check [--scope <featureId>]` / `veridia prove [<featureId>] [--diagnostics-only]` / `veridia evaluate-loop --input <file-or-stdin>` / `veridia drift-check [--base <rev> --head <rev>]` / `veridia pr-check [--base <rev> --head <rev>]` / `veridia impact <id>`
- **Tier 2 導出（Dual-Emit）**: `veridia emit [<featureId>] [--target tanstack-oracles|fast-check|markdown]`
- **実行安全・結果取込・封印**: `veridia preflight` / `veridia ingest --adapter <vitest|playwright|e2e> [--env <key>] [--partial] [--strict-cache]` / `veridia sanitize-log <file>` / `veridia seal-run`
- **承認前**　`veridia review <featureId> --gate <gate1|gate2|gate1+2> [--audit-summary <json-or-file>]`
- **決裁**　`veridia decide <gate1|gate2|gate1+2> --feature <featureId> --outcome <approved|rejected> --decided-by <actor> --operation-id <id> [--review-hash <hash>] [--audit-summary <json-or-file>] [--note <text>]`（approved はハッシュ必須）
- **回答・還流**　`veridia answer <questionId> --answer <text> --rationale <text> --decided-by <actor> --operation-id <id> [--expected-answer-hash <hash>]` / `veridia defect <action>` / `veridia record-escape`
- **可視化・Hook**: `veridia ui [--port <n>]` / `veridia report --static` / `veridia hook --platform <claude-code|codex|antigravity>`

`drift-check` と `pr-check` は `--base` と `--head` の両方を指定すれば Git ツリー間、両方を省略すれば作業ツリーを検査する。片方だけの指定は用法エラー（終了コード 2）とする。

### 7.3 実行時ハードガードレール（本番保護・AI E2E 統制・機密保護）

1. **二段の本番環境遮断**: E2E 実行前に `veridia preflight` が `playwright.config.*`・`e2e.config.*`・`.env*` の接続先 URL を静的検査して `project.yaml` の `allowedEnvironments` 外を遮断し、さらに3プラットフォーム別の `PreToolUse` Hook アダプターがシェル・ブラウザ・`adb` 等の破壊的／許可外アクセスを実行前にブロックする（`qa/project.yaml` 不在時はオフラインで早期終了。Phase 2 の非 Node 環境の目標は起動込み `<20ms`）。
2. **`e2e.com` 循環オラクル＆回帰隠蔽の完全防止**:
   - `agent.assert()` は原則禁止（`script-auditor` P1 指摘）。
   - `agent.act()` は単一操作粒度に限定し、直後に必ず決定論的 `expect()` を置く。
   - `CanonicalResult` に `executionMode: "deterministic" | "replay_cache" | "live_llm"` と `modelCalls: number` を保持し、回帰実行時の `--strict-cache` では **`modelCalls > 0`（UI変化によるキャッシュミス→ライブ LLM 自動迂回）を無条件 Pass にせず Gate 3 / 要確認 Fail へ倒す**。API 障害等は `runner_infra`（`blocked`）へ分離する。
3. **モバイル＆ログ機密サニタイズ**: Android `adb logcat --pid` 強制、Gboard クリップボード履歴・iOS `simctl log`・JWT・Bearer・Cookie・API キーを `veridia sanitize-log` で除去し、Phase 2 で `veridia check` でも証跡テキストを自動スキャンする。

---

## 8. 段階的実装ロードマップと検収

固定日数で凍結せず、検収で確かめた範囲を段階的に確定する。

| Phase | 実装スコープ | 完了条件 |
|---|---|---|
| **Phase 0** 基盤 | モノレポ・正本・CLI 基盤・派生索引 | 基盤の互換性と復旧を確認する。設計モードの中身は後続で検収 |
| **Phase 1** 上流 MVP | 風化防止・形式検算・レビュー・Gate 1/2・ブリーフ・構造／探索・上流7資産 | #21 の外部検収でスキーマと引き渡し契約を確認して凍結 |
| **Phase 2**<br>下流システム検証・Gate 3/4・3プラグイン | ・実 API の単一リクエストと多クエリ MR の検証<br>・`IngestAdapter` 3系統（`Vitest` JSON / `Playwright` JSON / `e2e.com` JSON `--strict-cache`）<br>・`preflight` / `sanitize-log` / `seal-run` / `record-escape`<br>・SBTM 探索・欠陥9状態・ODC 集計・Gate 3 例外発火・Gate 4 `EXIT` 評価<br>・残り全スキル／チェッカー＆ Claude Code・Codex・Antigravity 3プラグイン生成 | ・実 API の正常系と欠陥を仕込んだ例で、承認済み仕様からのケース導出、実行、合否判定、結果取込、証跡封印、`CASE-*` から要求への逆引きまでを実証する。正常系は成功し、仕込んだ欠陥は検出すること。<br>・3プラットフォームそれぞれの実機で Thin Plugin・スキル・`PreToolUse` Hook（許可外 URL 遮断）が正常動作（非 Node リポオフライン起動 `<20ms` 目標を計測）<br>・`git diff --exit-code plugins/` 同期検証・Windows CI 通過 |
| **Phase 3**<br>チーム画面 UI ＆ 検出力実証 | ・`veridia ui`（Tier 1 集中レビュー画面、Z3 反例・隙間ビジュアライザ、Assurance & トレーサビリティ図、画面からの Gate 決裁／質問回答／Waiver 入力）<br>・`veridia report --static`（CI PR プレビュー用単体静的バンドル）<br>・バグ仕込みサンプルアプリでの E2E 検出力＆保守コスト実証ベンチマーク | ・ブラウザ UI からの決裁が `qa/decisions/` へ正確に保存・ハッシュ検証されること（XSS 耐性テスト含む）<br>・バグ仕込みベンチマークアプリで境界不具合・仕様隙間・Silent Workaround 回帰を確実に捕捉できること |

#17 完了後、オーナーが #41 で外部1機能の先行検収結果と着手可否を記録する。未達なら #41 を閉じず #18・#19 を保留する。#21 の正式検収で通常レビューと比較し、見逃しの検出、誤検知・不要な停止、レビュー時間、再承認コスト、引き渡し後の手戻りを分母・条件付きで記録する。未観測はゼロと区別し、#24 へ引き継ぐ。

#41 では既存5指標とともに、Anchor・境界ペアで残ったルール数と代表点の効果・所要時間・未導出率、最初のテストを書くまでの転記・変換・再解釈・再計算、同じ仕様の通常レビューとの総時間・発見内容・再承認負担の差を記録する。代表点未導出時の出力拒否や公開 `cases.json` の採否は #41 の実測後に独立した #42 で判断する。#42 は #4 の子にも #18 の着手条件にも含めない。

---

## 9. 設計決定トレーサビリティ一覧

| 領域 | 当初方針と Step 2 合意 |
|---|---|
| **統合形態・スコープ** | 単一基盤 `veridia` として統合構築。Shift-Left（実装前）と既存システムブラックボックス QA の両モードに対応し、品質管理と価値判断の統合基盤とする（旧 Python 版の186テスト互換縛りは撤廃）。 |
| **価値判断モデル** | ISO 29119-2 / ISTQB / Staats / Assurance 2.0 / ODC に基づく **4ゲート体系**（Gate 1 計画・Tailoring、Gate 2 仕様・オラクル妥当性＆Defeater、Gate 3 異常時のみの動的制御、Gate 4 完了・不完全さ受容 `revisitAt`・ODC＆流出還流）。リスク比例原則と論証自動合成で文書肥大化を防止。 |
| **下流・中流の責務境界** | 2層分離を徹底。中流（コード内部の PBT/MBT・変異テスト）は自作せず、`@tanstack/oracles` 等へ Shift-Left ブリーフとして純粋に引き渡す。`veridia` の出荷判定は対象別の上流承認（形式対象は証明、非形式対象は代替検証の確認）＋直轄ブラックボックス検証（`Vitest` 契約 / `Playwright` / `e2e.com` / `SBTM`）で自立完結させる。 |
| ランタイム | 現行ビルドで未圧縮の CLI コア JS 本体のみ 1,000,000 bytes 未満を強制。ソルバ・UI・配布資産は別計測。#8・#36 |
| 形式保証 | 宣言範囲・必須検算・独立診断・境界を分ける。#12〜#16 |
| 共通ケース | 到達性の証人、境界ペア、未カバーの仕様ルールへの代表点補完、承認後の Dual-Emit をつなぐ。#12・#13・#15・#17 |
| リスク・承認 | #35 安全弁、#37 共通判定、#38 レビュー、#9 記録、#16 形式承認 |
| チーム運用 | 根拠と決裁の保護、旧新範囲での検査、世代混在検出。#10・#11・#17 |
| 配布・検収 | #18・#19 の範囲を明示し、#20 の上流7資産を #21 で検収。最終構成は7スキル・4ロール・3ガイド・共通規則 |
