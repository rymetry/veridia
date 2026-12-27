# `veridia` 最終方針・アーキテクチャ設計・段階的実装計画書（v6 Master Plan）

- **作成日**: 2026-12-27
- **プロジェクト名**: **`veridia`** — 統合ソフトウェア品質管理 × ニューロシンボリック価値判断基盤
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
   人間・チームが50件の自然言語テストケースを目視検算する運用を廃止する。人間が読み・判断・保守する正本（Tier 1）は **「①価値プロファイルとリスク配分」「②機能別の前提制約・基底ケース（Anchor 2〜3点）・関係式（MR 3〜5本）・高リスク反証（Defeater）」「③質問回答・欠陥裁定・探索チャーター方針」「④不完全さ受容・Waiver 台帳」** の4点（1機能あたり数十行）に厳格限定し、残りの詳細ケース展開・境界値表・テストデータ・論証ツリー（Tier 2）は Z3 と決定論エンジンが自動導出する。
2. **「4ゲート × Assurance 2.0」による正直な品質ガバナンス**:
   「カバレッジ100%＝完全」という錯覚を排し、**プロセスの妥当性（Tailoring & ODC）**、**導出した基準自体の妥当性（Defeater 反証 & Z3 一意性反駁）**、および **不完全さの自覚的受容（モデルの捨象前提・未検証領域と有効期限 `revisitAt` の明示管理）** を第一級のデータとして扱う。
3. **上流・中流・下流の美しい3層補完（車輪の再発明ゼロ）**:
   `veridia` は **上流（言語非依存の仕様検算・価値判断・Shift-Left 引き渡し）** と **下流（ブラックボックスシステム検証・探索的テスト・証跡封印・出荷決裁）** を担い、**中流（コード内部の単体・結合・PBT・ミューテーションテスト実行）** は `@tanstack/oracles`（TS）や `Hypothesis`（Python）等の既存開発ツールへ Shift-Left ブリーフとして一方通行で引き渡す。開発コードのテストファイルと QA 基盤の二重管理・逆結合を作らない。
4. **MCP サーバーを廃した「単一高速 CLI ＋ Thin Plugins ＋ `veridia ui`」構成**:
   常駐 `stdio` MCP サーバーやバックグラウンドデーモンを持たず、人間・AI エージェント（Claude Code / OpenAI Codex / Google Antigravity）・Git Hook・CI・ローカル Web UI の全員が同一の単一 CLI / コアエンジンを呼び出すシンプルで壊れない構造を採る。
5. **チーム開発・非 Node リポジトリ・CI 非依存の継続メンテナンス**:
   機能単位の凝集ファイル分割と運用イベント単位の個別ファイル分割で並列ブランチの Git マージ競合をゼロ化し、GitHub `CODEOWNERS` で決裁権限を統制する。また `watchPaths` ドリフト検査と Waiver 期限検査を「エージェント Hook・ローカル Git `pre-push`・UI 起動時・リモート CI」の4層で動かし、仕様と品質資産の風化を防ぐ。

### 1.2 明確な Non-Goals（作らないもの）

- **独自の PBT / Stateful MBT ランタイムライブラリの自作はしない**: `fast-check` ラッパーや参照モデル実行エンジンは作らず、TypeScript 開発層では `@tanstack/oracles`（`oracleProperty`）や素の `Vitest + fast-check` を標準出力ターゲットとして活用する。
- **独自のコード変異テストエンジンの自作はしない**: コードへのミュータント注入は `@tanstack/oracles` の `oracle-gaps` や `@mizchi/mutator` 等の開発層ツールに委ねる。
- **ローカル `stdio` MCP サーバーや暗黙の常駐デーモンは作らない**: コンテキスト消費・常駐プロセスの Z3 WASM メモリリーク／デッドロック・3プラットフォーム間の MCP 設定非互換を根絶するため、CLI と Thin Skills に一本化する。
- **初期フェーズでの重厚な中央集権 DB サーバー（PostgreSQL 常時必須構成）は採らない**: Git ネイティブ分割ストレージ＋派生 `node:sqlite` インデックス＋CI プレビュー配信でサーバー維持費ゼロのチーム運用を実現しつつ、`ArtifactStore` 抽象インターフェースにより将来の共有サーバー拡張口のみ確保する。

---

## 2. エコシステム境界と全体アーキテクチャ

### 2.1 上流・中流・下流の3層サンドイッチ構造（`TanStack Oracles` 等との補完関係）

```mermaid
flowchart TB
    subgraph UP["① 上流：仕様・リスク・形式検算レイヤ（veridia Core — 言語非依存）"]
        REQ["要求・仕様整理 / 既存システム事実観察 (observe-behavior)"]
        G1["Gate 1: 価値ルーブリック・リスク評価・Tailoring・検証配分"]
        Z3["宣言的ルール AST (変数軸 + 前提制約 + Anchor 2〜3点 + MR 3〜5本)<br>Z3 静的証明: 隙間(SAT) / 衝突(UNSAT) / 曖昧さ(f1≠f2) / 境界ペア逆算"]
        G2["Gate 2: 仕様境界裁定 & 独立レッドチーム Defeater 反証決裁"]
        REQ --> G1 --> Z3 --> G2
    end

    subgraph MID["② 中流：コード実装・内部ロジック検証レイヤ（開発リポジトリ / PR CI 責務）"]
        BRIEF["Shift-Left 開発ブリーフ（一方通行の引き渡し・二重管理なし）<br>確定法則 + Z3境界シード + @tanstack/oracles (oracleProperty) 等ひな形"]
        DEVTEST["開発コード層テスト実行<br>TS: @tanstack/oracles (fast-check MBT/PBT + oracle-gaps 変異検査)<br>他言語: Hypothesis / proptest / rapid / 単体・結合テスト"]
        BRIEF --> DEVTEST
    end

    subgraph DOWN["③ 下流：システム検証・探索・出荷決裁レイヤ（veridia Core — 実環境ブラックボックス）"]
        BB["ブラックボックス自動検証 (Z3導出ケース & 実環境統合)<br>API契約 (Vitest JSON) / Web (Playwright JSON) / Mobile・変動UI (e2e.com --strict-cache)"]
        SBTM["定性・探索的テスト (SBTM チャーター + PROOF + NFRチェックリスト)"]
        G3["Gate 3: モニタリング & 動的制御（異常トリガー発火時のみ起動）"]
        G4["Gate 4: 完了判定・不完全さ受容/Waiver(revisitAt)・証跡封印・ODCプロセス評価"]
        ESC["Shift-Right 本番/後工程流出還流 (受容済み領域 vs 基準/プロセス盲点の峻別)"]
        BB & SBTM --> G3 --> G4 --> ESC
    end

    G2 -->|"Track 1: 実装指針出力"| BRIEF
    G2 -->|"Track 2: システム検証導出"| BB & SBTM
    ESC -.->|"Anchor/MR 1行追加・Tailoring改善"| G1
```

### 2.2 システム構成図（ランタイム・データ・3プラットフォーム境界）

```mermaid
flowchart LR
    subgraph AGENTS["3プラットフォーム Thin Plugins（MCP不使用・実ファイル生成）"]
        CC["Claude Code<br>skills/ + agents/ + PreToolUse Hook"]
        CDX["OpenAI Codex<br>skills/ + hooks/"]
        AGY["Google Antigravity<br>plugin.json + rules/AGENTS.md + skills/ + PreToolUse Hook"]
    end

    subgraph CLI_CORE["veridia 単一エンジン（Node 22.13+/24・コア <600KB・デーモンレス）"]
        CLI["veridia CLI (--json 対応)<br>check / prove / emit / ingest / drift-check / seal-run / status"]
        SOLVER["Z3 短命隔離サブプロセス（ハードタイムアウト付）<br>1. OS native z3 (SMT-LIB2) → 2. workspace z3-solver → 3. ~/.veridia cache"]
        SQLITE[".veridia/index.sqlite (gitignore)<br>node:sqlite 派生検索キャッシュ (WAL + busy_timeout)"]
        UI["veridia ui（明示起動ローカルWeb UI）<br>& veridia report --static（CI PRプレビュー出力）"]
    end

    subgraph REPO["チーム Git リポジトリ（qa/）& 外部証跡ストレージ"]
        T1["Tier 1: 人間の判断正本（極小・高凝集）<br>project.yaml / features/*.yaml / decisions/* (CODEOWNERS)<br>incompleteness/* / questions/* / defects/* / exploratory/*.md"]
        T2["Tier 2: 機械導出レイヤ（linguist-generated / 人間レビュー不要）<br>generated/shift-left/*.md / generated/fixtures/*.json"]
        RUNS["マイルストーン封印ラン: runs/RUN-*/ (summary + manifest.sha256)<br>※大容量動画・トレースは S3/R2/CI Artifacts URI+SHA256 参照"]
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
| **Gate 1**<br>計画・テーラリング | 着手・計画時 | 1. **品質価値プロファイル**（何の失敗を最悪とみなすか）の確定<br>2. **プロセス強度（Tailoring）** の選択（`formal-critical` / `standard-e2e` / `exploratory-first` / `light-brief`）<br>3. リスク別 **検証投資・技法配分** と S.M.A.R.T. `EXIT` 基準の承認 | ・リスク乗算の非対称安全弁（`impact == 5 && probability >= 2 → High` 強制）<br>・期限到来済み Waiver / 不完全さ台帳（`revisitAt`）の自動警告<br>・`redteam-auditor` によるリスク見落とし・過小テーラリング指摘 |
| **Gate 2**<br>仕様・オラクル妥当性 | 分析・設計完了時<br>*(※低リスクはGate 1と一括決裁可)* | 1. AI が拡張したドメイン状態軸・前提制約・**Anchor（2〜3点）・MR（3〜5本）** の妥当性承認<br>2. Z3 が検出した **隙間（`SAT`）・衝突（`UNSAT`）・曖昧さ（`f1≠f2`）** のビジネス裁定<br>3. `High` リスク項目の **Defeater（反証疑念）** に対する消去または不完全さ受容判断 | ・Z3 による網羅性・無矛盾性・非退化（一意性）・死んだルール（到達不能条件）の数学的検査結果と具体反例<br>・`redteam-auditor` による「この Anchor＋MR を全て満たしてもなおユーザーが損をする壊れ方（モデルと現実の乖離）」の反証提示 |
| **Gate 3**<br>モニタリング＆動的制御 | **実行中の異常発火時のみ**<br>*(平常時は停止しない)* | 実行継続・スコープ変更・探索チャーター追加・上流差し戻し・環境中断のいずれかを判断 | **自動発火トリガー**：①上流仕様変更による承認失効（`stale`）、②中断基準ヒット／`runner_infra` 連続障害、③リスク予測と乖離した欠陥集中、④`e2e.com` 回帰でのライブ LLM 自己修復（`modelCalls > 0`）発生 |
| **Gate 4**<br>完了・不完全さ受容・ODC評価 | 出荷・マイルストーン判定時 | 1. **不完全さ受容台帳（Accepted Incompleteness & Waivers）** と再評価期限（`revisitAt`）の合意<br>2. 出荷可否（`Go` / `Conditional-Go` / `No-Go`）の最終決裁<br>3. ODC 分析に基づく次サイクルへのプロセス改善判断 | ・構造化 `EXIT` 条件と実測メトリクスの機械突合<br>・`evidence-auditor` による高リスク Pass 実測証跡・SBTM デブリーフ監査<br>・自動合成された Assurance サマリーと ODC（`Source × Trigger`）集計表 |

### 3.1 保守肥大化防止（Anti-Bloat）と Shift-Right 流出還流ルール

- **リスク比例原則と自動合成**: 明示的な Defeater 洗い出しは `High` リスク項目のみ必須とし、`Medium / Low` リスクは `project.yaml` の共通前提を自動継承する。肯定側の保証論証ツリーはグラフと Z3／実行結果から 100% 自動合成し、手書き文書保守を発生させない。
- **本番／後工程流出バグの峻別還流（`veridia record-escape`）**: リリース後に不具合が見つかった際、エンジンは不完全さ受容台帳と自動照合し、以下の2つを明確に区別する。
  1. **受容済み不完全さ領域での発生**: 「既知のトレードオフの顕在化」として記録し、次サイクルで受容閾値を引き上げるかだけを判断する（プロセス失敗と混同しない）。
  2. **検証済み主張領域からの流出**: 「導出基準（オラクル）またはプロセスの盲点」としてフラグを立て、ODC の `Source × Trigger` を記録した上で、該当機能の Tier 1 に **Anchor または MR を1行追加** して下流テストデータ・ブリーフを一括再生成する。

---

## 4. 標準テストプロセスと3つの設計モード

テスト計画・テスト分析・テスト設計はすべて `veridia` の共通上流フローに含まれ、仕様の性質に応じて3つの設計モードが同じトレーサビリティグラフ上で並走する。

### 4.1 エンドツーエンド標準フロー

1. **要求・仕様整理（＋既存システムの事実観察）**:
   要求（`REQ`）・仕様（`SPEC`）を構造化する。実装先行の既存システムで仕様が不明確な箇所は、合否判定権限を持たない中立スキル `observe-behavior` が実機の事実比較表を作成し、質問（`Q-*`）として人間の裁定を仰ぐ（現状実装の無批判な正解化＝循環オラクルを禁止）。
2. **リスク分析＆テスト計画（→ Gate 1）**:
   ISO/IEC 25010（機能適合性・セキュリティ・性能効率性・アクセシビリティ等）を含むリスクを評価し、Tailoring プロファイル・検証配分・S.M.A.R.T. 終了基準を定める。
3. **テスト分析（*What to test*）**:
   AI のオープンワールド知識で未記載のライフサイクル・状態軸（ロール降格、論理削除、期限切れ、同時更新、モバイル割り込み等）を候補提示し、テスト条件を抽出する。形式化対象では Z3 で未定義セル（`SAT`）とルール衝突（`UNSAT`）を洗い出し、`Q-*` で仕様の穴を塞ぐ。
4. **テスト設計（*How to test* → Gate 2）**:
   以下の **3つの設計モード** を対象特性に応じて適用する。
   - **モードA［形式・代数モード：`formal-z3-mr`］**: 権限（RBAC）、料金・税・クーポン計算、複合検索・ページング、在庫・状態不変条件に適用。宣言的 AST で「前提制約＋Anchor（2〜3点）＋MR（3〜5本）」を定義し、Z3 で一意性確認と境界反転ペア（例：`out(x1) ≠ out(x2)` となる `4999円 / 5000円`）の自動逆算を行う。
   - **モードB［構造モデルモード：`structured-model`］**: 画面遷移フローや多因子設定マトリクスに適用。状態遷移表・デシジョンテーブル・組合せモデルを宣言し、遷移パス／セル網羅ケースを機械導出する。
   - **モードC［定性・探索モード：`exploratory-sbtm`］**: UX 操作感、レイアウト崩れ、実機OS割り込み、AI 応答の自然さ等に適用。SBTM チャーター（狙い・時間枠・FEW HICCUPPS 観点）と ISO 25010 非機能チェックリストを設計する。
5. **テスト実装（Dual-Track 分岐）**:
   - **Track 1（開発層への Shift-Left 引き渡し）**: PR / Issue 添付用の Shift-Left 検証ブリーフ（確定仕様ルール、Z3 導出境界データ、TS 向け `@tanstack/oracles` の `oracleProperty` 法則ひな形・`oracle-gaps` 重点モジュール指針、他言語向け PBT 指針、受容した不完全さ）を生成する。ここで開発内部テストに対する `veridia` の責務は完了する。
   - **Track 2（システム検証テストウェア生成）**: `veridia` 直轄のブラックボックス検証として、API 契約テスト（`Vitest`）・Web E2E（`Playwright`）・モバイル/変動 UI E2E（`e2e.com`）・SBTM セッションシートを生成する。
6. **テスト実行・モニタリング制御（Gate 3）・完了判定（→ Gate 4）**:
   事前環境検査（`veridia preflight`）→ 自動実行結果 JSON 取込（`veridia ingest`）＆リアルタイム探索記録＋ログ機密サニタイズ（`veridia sanitize-log`）→ 欠陥9状態管理 → マイルストーン封印（`veridia seal-run`）→ Gate 4 出荷決裁・レポート出力。

---

## 5. データアーキテクチャ・宣言的 Z3 スキーマ・チーム運用設計

### 5.1 リポジトリ内の成果物ディレクトリ構造（`qa/` — Tier 1 / Tier 2 分離）

```text
<target-project>/
├─ .gitattributes                         # qa/generated/** linguist-generated=true（PR自動折りたたみ）
├─ .github/CODEOWNERS                     # /qa/decisions/** @org/qa-leads @org/product-owners
├─ .veridia/                              # ★ gitignore 対象（ローカル派生キャッシュ）
│  └─ index.sqlite                        # node:sqlite 自動同期RDB（WAL + busy_timeout=5000）
└─ qa/
   ├─ project.yaml                        # Tier 1: schemaVersion, 価値プロファイル, 許可環境, 共通前提, EXIT定義
   ├─ features/                           # Tier 1: 機能／モジュール単位の凝集ファイル（並列開発で競合しない）
   │  ├─ billing-coupon.yaml              # watchPaths, REQ/SPEC, RISK配分, 宣言的Z3モデル(Anchor/MR), Defeater
   │  └─ rbac-document.yaml
   ├─ exploratory/                        # Tier 1: 探索チャーター & 1周ごとのリアルタイム探索メモ (YAML frontmatter + MD)
   │  └─ SES-rbac-01.md
   ├─ questions/                          # Tier 1: 1件1ファイル分割（複数人同時起票・回答でも競合ゼロ）
   │  └─ Q-a8f3c1.yaml
   ├─ defects/                            # Tier 1: 1件1ファイル分割（9状態 + Severity/Priority + ODC Source/Trigger）
   │  └─ BUG-d41e9b.yaml
   ├─ incompleteness/                     # Tier 1: 不完全さ受容・Waiver台帳（revisitAt 期限・代替安全網必須）
   │  └─ INC-72b0e4.yaml
   ├─ decisions/                          # Tier 1: Gate 1〜4 決裁記録（対象ファイルSHA-256ハッシュ + CODEOWNERS保護）
   │  └─ GATE2-billing-coupon.yaml
   ├─ runs/                               # マイルストーン封印ランのみ Git 記録（日常PR CIはCI Artifactsのみ）
   │  └─ RUN-20261227-150000-f91a/
   │     ├─ summary.json                  # CanonicalResult 集計 (envKey, executionMode, modelCalls 含む)
   │     ├─ run-info.json                 # git commit, veridia version, modelId(不明時unknown), environment
   │     └─ manifest.sha256               # 封印ハッシュ（大容量動画・トレースは外部URI + SHA256を記録）
   └─ generated/                          # ★ Tier 2: 機械導出レイヤ（人間編集禁止・いつでも再生成可能）
      ├─ proofs/billing-coupon.proof.json # Z3 検算証明結果 & 導出された境界・代表ケースJSON
      ├─ briefs/billing-coupon.brief.md   # PR/チケット貼付用 Shift-Left ブリーフ (@tanstack/oracles ひな形含)
      └─ specs/billing-coupon.scenarios.md# 人間閲覧用の自然言語テストシナリオ表
```

### 5.2 Tier 1 機能ファイル＆宣言的形式ルール AST の具体イメージ（`qa/features/billing-coupon.yaml`）

任意の JS コード実行を排除し、ネイティブ `z3`（SMT-LIB2）と `z3-solver`（WASM）の双方へ決定論コンパイルでき、`veridia ui` 上でそのまま人間向けカードとして表示できる宣言的スキーマを採用する。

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
    summary: 小計5,000円以上で送料無料（500円免除）、割引後下限は0円とする
    risk:
      impact: 5          # 金額誤請求（価値ルーブリック最上位）
      probability: 3
      level: High        # impact==5 && prob>=2 安全弁により High 確定
    allocation:
      formalZ3Mr: true
      shiftLeftTarget: tanstack-oracles
      systemVerification: [vitest-contract, playwright]

formalModel:
  variables:
    subtotal: { type: Int, min: 1, max: 10000000 }
    discountRate: { type: Int, min: 0, max: 100 }
  functions:
    payableTotal:
      args: [subtotal, discountRate]
      returns: Int
      # 仕様ルール定義（Z3 隙間・矛盾・境界逆算の対象）
      rules:
        - id: RULE-free-ship
          when: { op: ">=", args: [{ op: "discounted", args: ["subtotal", "discountRate"] }, 5000] }
          then: { op: "discounted", args: ["subtotal", "discountRate"] }
        - id: RULE-paid-ship
          when: { op: "<", args: [{ op: "discounted", args: ["subtotal", "discountRate"] }, 5000] }
          then: { op: "+", args: [{ op: "discounted", args: ["subtotal", "discountRate"] }, 500] }
  helpers:
    discounted:
      args: [s, r]
      expr: { op: "div", args: [{ op: "*", args: ["s", { op: "-", args: [100, "r"] }] }, 100] }

  anchors: # 退化解 f(x)=0 を排除する基底具体例（2〜3点）
    - id: ANC-01
      desc: クーポンなし4,999円は送料500円加算で5,499円
      input: { subtotal: 4999, discountRate: 0 }
      expected: 5499
    - id: ANC-02
      desc: クーポンなし5,000円は送料無料で5,000円
      input: { subtotal: 5000, discountRate: 0 }
      expected: 5000
    - id: ANC-03
      desc: 100%割引時は小計0円扱いで送料500円のみ（または無料かの仕様境界ピン留め）
      input: { subtotal: 5000, discountRate: 100 }
      expected: 500

  metamorphicRelations: # 入力空間全体を拘束する関係式（3〜5本）
    - id: MR-no-coupon-penalty
      desc: 有効な割引クーポンを適用した結果、適用前より支払総額が増えてはならない（※送料閾値跨ぎの逆転バグ検知！）
      forall: [subtotal, r1, r2]
      where: { op: "<", args: ["r1", "r2"] }
      assert:
        op: "<="
        args:
          - { call: [payableTotal, "subtotal", "r2"] }
          - { call: [payableTotal, "subtotal", "r1"] }

defeaters: # Highリスクのみ必須：基準自体の妥当性反証
  - id: DEF-bill-01
    doubt: "MR-no-coupon-penalty が小計5,000円・5%割引（割引後4,750円＋送料500円＝5,250円＞5,000円）で実際に反例（UNSAT違反）を出すか？送料判定基準が割引前か割引後か仕様確認が必要"
    resolution: resolved_by_spec_update # Z3が即座に反例 subtotal=5000, r2=5 を検出し、ビジネス裁定へ接続
```

*(注目点：上記の例では Z3 を回した瞬間に `MR-no-coupon-penalty` と `RULE-paid-ship` が `subtotal=5000, discountRate=5` で衝突（5,000円の商品に5%クーポンを使うと支払額が5,250円に増えてしまう仕様バグ！）することを実装前にミリ秒で自動摘出できる。)*

### 5.3 鮮度管理（`stale` 自動伝播）と 4層マルチポイント風化防止

1. **承認の自動失効（Split-Brain 防止）**: `qa/decisions/GATE*.yaml` は承認時点の対象 Tier 1 ファイルの SHA-256 ハッシュを保持する。上流仕様・Anchor・MR が1文字でも変更されると、下流の生成物と承認状態は自動的に `stale` へ降格し、再検算・差分確認が完了するまで Gate 4 を通過できない。
2. **CI に依存しない4層風化防止トリガー（`veridia drift-check`）**:
   `watchPaths` に該当するソースコードが変更されたにもかかわらず Tier 1 仕様の確認が行われていないドリフトや、`incompleteness/*.yaml` の有効期限 `revisitAt` 到来を、以下の4箇所すべてで同一コマンド（実行時間 `<30ms`）により検知する。
   - **① エージェント Hook**: セッション開始時および `git commit` / PR 作成コマンド実行前のローカル即時通知
   - **② ローカル Git Hook（`pre-push`）**: `veridia init --git-hooks` による人間単体開発・CI 未整備リポジトリでの保護
   - **③ `veridia ui` / `veridia status` 起動時**: 画面最上段での鮮度切れ・期限到来ハイライト
   - **④ リモート CI（`veridia pr-check`）**: PR サマリーコメント出力とマージ前最終防衛線

---

## 6. 11スキル／エージェント構成と「最大3回の二段自己検証ループ」

### 6.1 厳選11スキル／エージェント体系

| 種別 | 名称 | 責務と権限境界 |
|---|---|---|
| **進行統括 (1)** | `veridia-manager` | 全体状況（`veridia status`）把握、Tailoring 提案、異常時の Gate 3 発火と誘導 |
| **作成・実行・保守スキル (6)** | `frame-risk-and-plan` | 要求/仕様整理、価値プロファイル設定、リスク評価、Tailoring、計画策定（→ Gate 1） |
| | `model-and-prove` | テスト分析（状態軸拡張）＋3設計モード（Z3 Anchor+MR / 構造モデル / SBTM）構築＆検算（→ Gate 2） |
| | `emit-and-automate` | Shift-Left ブリーフ出力（`@tanstack/oracles` 等対応）＋契約API / Playwright / `e2e.com` テスト生成 |
| | `execute-and-explore` | `preflight` → 自動テスト JSON 取込・SBTM 1周ごとリアルタイム探索メモ追記・`sanitize-log`・欠陥起票 |
| | `evaluate-release` | `EXIT` 突合、不完全さ受容/Waiver 整理、`seal-run`、ODC 分析、出荷判定準備（→ Gate 4） |
| | `evolve-and-triage` | Day-2 継続運用：コード変更ドリフト対応、仕様変更 `impact` 更新、本番流出バグの ODC 還流と MR 1行追加 |
| **中立観察ロール (1)** | `observe-behavior` | **【循環オラクル隔離】** 既存システムの事実挙動のみを非合否の比較表として観察記録する（期待値・Anchor/MR の確定や Pass/Fail 判定を厳禁とする専用ロール） |
| **独立敵対的チェッカー (3)** | `redteam-auditor` | **別コンテキスト起動**：Gate 1（リスク見落とし・過小 Tailoring）および Gate 2（Anchor/MR の現実乖離＝Defeater・状態軸漏れ）を敵対的に監査する |
| | `script-auditor` | **別コンテキスト起動**：テストコードの循環オラクル、`e2e.com` の `agent.assert()` 混入、複数操作丸投げ `agent.act()`、境界弁別力のない弱い `expect()` を監査する |
| | `evidence-auditor` | **別コンテキスト起動**：Gate 4 前に高リスク Pass の実測値証跡、SBTM 時間枠 50% 未満完了時の根拠記載（手抜き防止）、機密混入有無を監査する |

### 6.2 最大3回の「二段自己検証・反復改善ループ」プロトコル

ワンショット生成による精度不足を防ぎつつ、無限ループや「AI による勝手な仕様捏造」を確実に遮断するため、全作成スキルは以下の二段ループを標準実行する。

```mermaid
flowchart TD
    DRAFT["作成スキルが Tier 1 / スクリプト草案を生成"] --> INNER["【内側ループ：最大3回】<br>veridia check / prove (スキーマ & Z3 CEGIS 検算)"]
    INNER -->|"スキーマ違反 or 式AST翻訳ミス"| FIX_IN["エラー・unsat_core を見て翻訳を自己修復 (attempt <= 3)"]
    FIX_IN --> INNER
    INNER -->|"★仕様捏造ブレーカー発動!<br>仕様書自体の矛盾(UNSAT) / 未定義隙間(SAT)"| HUMAN_Q["即座にループ停止！<br>勝手に仕様を補わず Q-* / Gate 2 人間裁定へ提示"]
    INNER -->|"機械検算クリア"| OUTER["【外側ループ：最大3回】<br>独立コンテキストの敵対的チェッカー監査"]
    OUTER -->|"P0/P1 指摘あり (round < 3)"| FIX_OUT["指摘に基づき修正 (iterationCount 記録)"]
    FIX_OUT --> INNER
    OUTER -->|"3往復で未収束 or ドメイン解釈対立"| ESCALATE["無限ループ防止：両論併記で人間ゲートへエスカレーション"]
    OUTER -->|"P0/P1 ゼロ"| GATE["人間価値判断ゲート (Gate 1 / 2 / 4) へ提出"]
```

---

## 7. モノレポ構成・CLI・安全ガードレール仕様

### 7.1 `veridia` 開発モノレポ構成（`rymetry/repo-template` 準拠）

開発ワークスペース用資産（`.agents/` 等）と、ユーザーへ配布するパッケージ／3プラットフォーム Thin Plugins（`plugins/*/`）を厳格に分離する。

```text
veridia/
├─ .agents/ & .claude/ & .codex/        # ★ veridia 開発専用（repo-template 安全 Hooks + 開発5スキル・配布除外）
├─ .github/
│  ├─ workflows/{ci.yml,release.yml}    # 必須ジョブ `check`（SHAピン留め・Node 24 + Node 22 マトリクス・Windows検証）
│  └─ scripts/{setup-repo,sync-skills}.sh
├─ docs/
│  ├─ plans/2026-12-27-veridia-architecture-and-plan.md  # 本マスター計画書
│  └─ architecture/overview.md          # 層境界・依存方向・禁止ルール定義
├─ core-assets/                         # ★ Thin Plugins の単一ソース（11スキル・3エージェント・3ガイド・ルール）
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
└─ package.json                         # pnpm@10.8.0, Node >=22.13.0 (dev: Node 24), Vitest, @mizchi/mutator, esbuild
```

### 7.2 単一 CLI コマンド体系（全コマンド `--json` 構造化出力対応）

- **初期化・環境**: `veridia init [--git-hooks]` / `veridia setup-solver` / `veridia status`
- **検証・形式証明・風化検知**: `veridia check [--scope <feat>]` / `veridia prove [<feat>]` / `veridia drift-check` / `veridia pr-check` / `veridia impact <id>`
- **Tier 2 導出（Dual-Emit）**: `veridia emit [<feat>] [--target tanstack-oracles|fast-check|markdown]`
- **実行安全・結果取込・封印**: `veridia preflight` / `veridia ingest --adapter <vitest|playwright|e2e> [--env <key>] [--partial] [--strict-cache]` / `veridia sanitize-log <file>` / `veridia seal-run`
- **判断・運用記録・還流**: `veridia decide <gate>` / `veridia answer <q-id>` / `veridia defect <action>` / `veridia record-escape`
- **可視化・Hook**: `veridia ui [--port <n>]` / `veridia report --static` / `veridia hook --platform <claude-code|codex|antigravity>`

### 7.3 実行時ハードガードレール（本番保護・AI E2E 統制・機密保護）

1. **二段の本番環境遮断**: E2E 実行前に `veridia preflight` が `playwright.config.*`・`e2e.config.*`・`.env*` の接続先 URL を静的検査して `project.yaml` の `allowedEnvironments` 外を遮断し、さらに3プラットフォーム別の `PreToolUse` Hook アダプターがシェル・ブラウザ・`adb` 等の破壊的／許可外アクセスを実行前にブロックする（`qa/project.yaml` 不在時は数msで即時通過）。
2. **`e2e.com` 循環オラクル＆回帰隠蔽の完全防止**:
   - `agent.assert()` は原則禁止（`script-auditor` P1 指摘）。
   - `agent.act()` は単一操作粒度に限定し、直後に必ず決定論的 `expect()` を置く。
   - `CanonicalResult` に `executionMode: "deterministic" | "replay_cache" | "live_llm"` と `modelCalls: number` を保持し、回帰実行時の `--strict-cache` では **`modelCalls > 0`（UI変化によるキャッシュミス→ライブ LLM 自動迂回）を無条件 Pass にせず Gate 3 / 要確認 Fail へ倒す**。API 障害等は `runner_infra`（`blocked`）へ分離する。
3. **モバイル＆ログ機密サニタイズ**: Android `adb logcat --pid` 強制、Gboard クリップボード履歴・iOS `simctl log`・JWT・Bearer・Cookie・API キーを `veridia sanitize-log` で除去し、`veridia check` でも証跡テキストを自動スキャンする。

---

## 8. 段階的実装ロードマップと想定期間

ビッグバン開発を避け、**Phase 1 完了時点（着手から約2〜3週間）で実案件の仕様検算・価値判断・Shift-Left 開発引き渡しに実戦投入できる縦割りマイルストーン**で進める。

| Phase | 期間目安<br>*(AI活用1名 / 2〜3名並列)* | 実装スコープ | 完了ゲート（Definition of Done） |
|---|---|---|---|
| **Phase 0**<br>基盤＆コアスキーマ凍結 | **0.5〜1週間**<br>*(並列: 3〜4日)* | ・`rymetry/repo-template` 適用・`pnpm` モノレポ構築<br>・`packages/schema`（Tier 1 YAML・宣言的式 AST・9状態 Bug・ODC・Incompleteness）確定<br>・アトミック `ArtifactStore` ＋ `node:sqlite` インデックス基盤 ＋ CLI 骨格 | ・`self-test.sh`、ESLint、TypeScript `strict`、Vitest 基盤通過<br>・4大代表ジャンル（検索・料金計算・RBAC・状態遷移）のゴールデン YAML フィクスチャがスキーマ検証を通過 |
| **Phase 1**<br>上流コア MVP<br>*(Z3検算＋Gate 1/2＋Shift-Left)* | **1.5〜2.5週間**<br>*(並列: 1〜1.5週間)*<br>**★ここで実戦投入開始** | ・`packages/formal`：式 AST → SMT-LIB2 / Z3 短命隔離サブプロセス（隙間 `SAT`・衝突 `UNSAT`・一意性 `f1≠f2`・死んだルール・境界ペア逆算）<br>・`veridia check / prove / emit / drift-check / pr-check` ＋ Git `pre-push` Hook<br>・`@tanstack/oracles` / Markdown 向け Shift-Left ブリーフ出力<br>・上流スキル（`frame-risk-and-plan`, `model-and-prove`, `redteam-auditor`）＋二段3回ループ実装 | ・クーポン送料逆転バグや RBAC Blind Write 等の仕様矛盾を Z3 がミリ秒で自動検出できる単体・統合テスト通過<br>・コアエンジンの `@mizchi/mutator` 差分変異テスト通過<br>・実プロジェクトの仕様策定 PR で Shift-Left ブリーフ出力が機能すること |
| **Phase 2**<br>下流システム検証・Gate 3/4・3プラグイン | **1.5〜2.5週間**<br>*(並列: 1〜1.5週間)* | ・`IngestAdapter` 3系統（`Vitest` JSON / `Playwright` JSON / `e2e.com` JSON `--strict-cache`）<br>・`preflight` / `sanitize-log` / `seal-run` / `record-escape`<br>・SBTM 探索・欠陥9状態・ODC 集計・Gate 3 例外発火・Gate 4 `EXIT` 評価<br>・残り全スキル／チェッカー＆ Claude Code・Codex・Antigravity 3プラグイン生成 | ・3プラットフォームそれぞれの実機で Thin Plugin・スキル・`PreToolUse` Hook（許可外 URL 遮断）が正常動作（非 Node リポオフライン起動 `<20ms` 確認）<br>・`git diff --exit-code plugins/` 同期検証・Windows CI 通過 |
| **Phase 3**<br>チーム画面 UI ＆ 検出力実証 | **1.5〜2週間**<br>*(並列: 約1週間)* | ・`veridia ui`（Tier 1 集中レビュー画面、Z3 反例・隙間ビジュアライザ、Assurance & トレーサビリティ図、画面からの Gate 決裁／質問回答／Waiver 入力）<br>・`veridia report --static`（CI PR プレビュー用単体静的バンドル）<br>・バグ仕込みサンプルアプリでの E2E 検出力＆保守コスト実証ベンチマーク | ・ブラウザ UI からの決裁が `qa/decisions/` へ正確に保存・ハッシュ検証されること（XSS 耐性テスト含む）<br>・バグ仕込みベンチマークアプリで境界不具合・仕様隙間・Silent Workaround 回帰を確実に捕捉できること |

- **全体想定期間**: AI フル活用の主担当1名で **約1.5〜2ヶ月（5〜8週間）**、2〜3名チーム並列で **約1ヶ月強（3.5〜5週間）**。最大の技術的勘所は Phase 1 の「宣言的式 AST の表現力バランスと、自然言語仕様→式 AST 翻訳プロンプトの4ジャンル実データチューニング」にあるため、ここへ最優先で時間を割く。

---

## 9. 設計決定トレーサビリティ一覧（`/grill-me` 合意事項サマリー）

| 領域 | 決定内容（Q1〜Q31 合意結果） |
|---|---|
| **統合形態・スコープ** | 単一基盤 `veridia` として統合構築。Shift-Left（実装前）と既存システムブラックボックス QA の両モードに対応し、品質管理と価値判断の統合基盤とする（旧 Python 版の186テスト互換縛りは撤廃）。 |
| **価値判断モデル** | ISO 29119-2 / ISTQB / Staats / Assurance 2.0 / ODC に基づく **4ゲート体系**（Gate 1 計画・Tailoring、Gate 2 仕様・オラクル妥当性＆Defeater、Gate 3 異常時のみの動的制御、Gate 4 完了・不完全さ受容 `revisitAt`・ODC＆流出還流）。リスク比例原則と論証自動合成で文書肥大化を防止。 |
| **下流・中流の責務境界** | 2層分離を徹底。中流（コード内部の PBT/MBT・変異テスト）は自作せず、`@tanstack/oracles` 等へ Shift-Left ブリーフとして純粋に引き渡す。`veridia` の出荷判定は仕様証明＋直轄ブラックボックス検証（`Vitest` 契約 / `Playwright` / `e2e.com` / `SBTM`）で自立完結させる。 |
| **ランタイム・CLI一本化** | ローカル MCP サーバーと常駐デーモンを全面廃止し、単一高速 CLI（`<600KB` コア）＋ Thin Plugins ＋ 明示起動 `veridia ui` に統一。Z3 は短命サブプロセスに完全隔離し、ネイティブ `z3` / `z3-solver` WASM 両対応でフリーズとメモリリークを根絶。 |
| **チームデータ・風化防止** | Tier 1（人間の判断正本：機能単位凝集ファイル＋運用イベント個別分割ファイル＋`CODEOWNERS` 決裁統制）と Tier 2（機械導出：人間レビュー不要）に分離し、検索は `.veridia/index.sqlite`（`node:sqlite`）で高速化。`watchPaths` と `revisitAt` をローカル Hook 2種＋UI＋CI の4層で継続監視する。 |
| **スキルと反復ループ** | 計11構成（統括1＋作成保守6＋中立観察 `observe-behavior` 1＋独立敵対的チェッカー3）。「内側：Z3/CLI 機械自己修復ループ（最大3回・**仕様捏造ブレーカー付き**） × 外側：敵対的レビューループ（最大3回）」を標準プロトコル化する。 |
