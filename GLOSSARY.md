# Veridia Domain Glossary

`veridia`（統合ソフトウェア品質管理 × ニューロシンボリック価値判断基盤）の正本ドメイン用語集である。後続の仕様策定（`/to-spec`）およびチケット分割（`/to-tickets`）において、語彙・境界・不変条件を統一する目的で [マスター計画書](docs/plans/2026-12-27-veridia-architecture-and-plan.md) に厳格準拠して定義する。

> 本用語集はマスター計画書で確定しているドメイン概念のみを定義する。計画書に列挙されていない具体的な状態名・分類値・詳細閾値は推測せず、後続仕様で確定する旨を明記する。

---

## アーキテクチャ境界とデータ層

**Tier 1（人間の判断正本）**:
人間・チームが読み・判断・保守する極小・高凝集の正本データ層（1機能あたり数十行に厳格限定）。**Value Profile** とリスク配分、機能別の前提制約・**Anchor**・**Metamorphic Relation (MR)**・高リスク **Defeater**、**Question (`Q-*`)** 回答・欠陥裁定・**SBTM** チャーター方針、**Accepted Incompleteness / Waiver** 台帳および **Decision Record** のみを収める。
_Avoid_: 手動テストケース集, テスト仕様書一式, マスターテストリスト

**Tier 2（機械導出レイヤ）**:
**Tier 1** から Z3 ソルバと決定論エンジンが自動導出する詳細成果物層（詳細ケース展開、境界値表、テストデータ、論証ツリー、**Shift-Left Brief**、自然言語テストシナリオ表など）。人間の手動編集・目視レビュー対象とせず、常に **Tier 1** から再生成可能である。
_Avoid_: 手動保守ケース, 編集可能テスト仕様

**Three-Layer Sandwich Architecture（3層サンドイッチ構造）**:
品質検証の責務を「上流（`veridia` による言語非依存の仕様検算・価値判断・Shift-Left 引き渡し）」「中流（開発リポジトリ側のコード内部単体・結合・PBT・変異テスト）」「下流（`veridia` 直轄の実環境ブラックボックス検証・探索・証跡封印・出荷決裁）」の3層へ分離するエコシステム境界モデル。`veridia` は上流と下流を担い、中流のテスト実行エンジンは自作せず既存開発ツールへ委ねる。
_Avoid_: オールインワンテスト基盤, 単層統合ランナー

**Dual-Track / Dual-Emit（デュアルトラック / デュアルエミット）**:
**Gate 2** で妥当性を確定した **Tier 1** 仕様・形式モデルから、用途と責務の異なる2系統の下流成果物を同時導出する仕組み。Track 1 は開発層への一方通行 **Shift-Left Brief** 引き渡し、Track 2 は `veridia` 直轄のブラックボックスシステム検証テストウェア（API 契約 `Vitest`・Web E2E `Playwright`・モバイル／変動 UI E2E `e2e.com`・**SBTM** セッションシート）生成を担う。
_Avoid_: 単一コード生成, 開発テスト双方向同期

**Shift-Left Brief（Shift-Left 開発ブリーフ）**:
**Dual-Track / Dual-Emit** の Track 1 として PR・Issue へ添付するために自動生成される **Tier 2** 開発向け検証指針。確定仕様ルール、Z3 導出境界データ、TypeScript 向け `@tanstack/oracles`（`oracleProperty` 法則ひな形・`oracle-gaps` 重点モジュール指針）や他言語向け PBT 指針、および受容済み不完全さを含み、開発テストコードとの二重管理・逆結合を作らない一方通行の引き渡し文書である。
_Avoid_: 開発テスト同期ファイル, 共有テスト仕様書

**Thin Plugin（シンプラグイン）**:
ローカル `stdio` MCP サーバーや常駐デーモンを全面排除し、単一 CLI 呼び出しに統一して Claude Code / OpenAI Codex / Google Antigravity の3プラットフォームへ配布する軽量プラグイン。スキル・独立ロール・オンデマンドガイド・常時ルール・プラットフォーム別 Hook アダプターで構成される。
_Avoid_: MCP サーバー, 常駐デーモン, バックグラウンドエージェント

---

## 4ゲート価値判断と Assurance 2.0

**Gate 1（計画・テーラリングゲート）**:
着手・計画時に人間が価値判断を決裁するゲート。**Value Profile** の確定、**Tailoring** プロファイルの選択、リスク別の検証投資・技法配分、および構造化 **EXIT Criteria** の承認を行い、事前材料として **Asymmetric Risk Safeguard**・期限到来済み **`revisitAt`** 警告・**`redteam-auditor`** 指摘を受ける。
_Avoid_: テスト計画書レビューのみ, 形式チェック

**Gate 2（仕様・オラクル妥当性ゲート）**:
分析・設計完了時に人間が仕様とテスト基準の妥当性を決裁するゲート（低リスク項目は **Gate 1** と一括決裁可）。AI が拡張した状態軸・前提制約・**Anchor**・**Metamorphic Relation (MR)** の承認、Z3 が検出した隙間（`SAT`）・衝突（`UNSAT`）・曖昧さ（`f1≠f2`）のビジネス裁定、および `High` リスク **Defeater** の消去または不完全さ受容を決裁する。
_Avoid_: テストケース全件目視レビュー

**Gate 3（モニタリング＆動的制御ゲート）**:
テスト実行中に異常トリガーが発火したときのみ起動し、継続・スコープ変更・探索チャーター追加・上流差し戻し・環境中断を判断する動的制御ゲート（平常時は停止しない）。自動発火トリガーは①上流変更による承認失効（**Stale Propagation**）、②中断基準ヒット／**Runner Infrastructure Failure (`runner_infra`)** 連続障害、③リスク予測と乖離した欠陥集中、④`e2e.com` 回帰でのライブ LLM 自己修復（`modelCalls > 0`）発生の4種である。
_Avoid_: 常時停止ゲート, 定例進捗会議

**Gate 4（完了・不完全さ受容・ODC評価ゲート）**:
出荷・マイルストーン判定時に最終決裁を行うゲート。**Accepted Incompleteness / Waiver** 台帳と **`revisitAt`** の合意、構造化 **EXIT Criteria**・**`evidence-auditor`** 監査・**Assurance 2.0 / Eliminative Induction** の自動合成サマリーに基づく出荷可否（`Go` / `Conditional-Go` / `No-Go`）の決裁、および **ODC** 分析による次サイクルへのプロセス改善判断を行う。
_Avoid_: カバレッジ数値だけの出荷判定

**Value Profile（価値プロファイル）**:
プロジェクトにおいて「どの失敗を最悪とみなすか」を定義する価値ルーブリック。**Gate 1** で **Tier 1** に確定され、リスク評価の影響度（`impact`）と検証投資の優先配分の判断根拠となる。
_Avoid_: 汎用優先度ラベル, 単なる重要度タグ

**Asymmetric Risk Safeguard（非対称リスク安全弁）**:
影響度（`impact`）と発生確率（`probability`）の単純乗算によって致命的リスクが過小評価されるのを防ぐリスク算出ルール。`impact == 5 && probability >= 2` を満たす項目を強制的に `High` リスクへ確定させる。
_Avoid_: 単純乗算リスクスコア

**Tailoring（テーラリング）**:
対象システムや機能のリスク特性に応じて検証プロセスの強度を選択する仕組み。**Gate 1** で `formal-critical` / `standard-e2e` / `exploratory-first` / `light-brief` の4プロファイルから選択する（各プロファイルの具体的な適用条件や必須成果物マトリクスは後続仕様で定義）。
_Avoid_: テスト省略, 品質基準の緩和

**Risk-Proportionality Principle（リスク比例原則）**:
品質資産の保守肥大化を防ぐため、検証の厳密さをリスク水準（`High` / `Medium` / `Low`）へ比例させる原則。明示的な **Defeater** 反証は `High` リスク項目のみ必須とし、`Medium` / `Low` リスクはプロジェクト共通前提を自動継承するとともに、`Low`（低リスク）項目では **Gate 1**・**Gate 2** の一括決裁も許容する。
_Avoid_: 全機能一律フル検証

**EXIT Criteria（EXIT 基準）**:
テスト完了および出荷可否を客観判定するために **Gate 1** で承認される、構造化された S.M.A.R.T. 終了基準。**Gate 4** で実測メトリクスと機械突合される。
_Avoid_: 曖昧な完了感, 単純カバレッジ目標のみ

**Decision Record（決裁記録）**:
**Gate 1**〜**Gate 4** における人間の承認・裁定結果を保存する **Tier 1** 記録（`CODEOWNERS` により決裁権限を統制）。承認時点の対象 **Tier 1** ファイルの SHA-256 ハッシュを保持し、**Stale Propagation** の基準点となる。
_Avoid_: チャット上の口頭承認, 議事録メモ

**Assurance 2.0 / Eliminative Induction（消去帰納法）**:
「カバレッジ 100% ＝完全」という錯覚を排し、**Defeater** の体系的消去と **Accepted Incompleteness / Waiver** の明示によって妥当性を根拠づける品質保証枠組み（ISO/IEC/IEEE 15026-2 準拠）。肯定側の保証論証ツリーはトレーサビリティグラフ・Z3 証明・実行結果から 100% 自動合成し、手書き文書保守を発生させない。
_Avoid_: 手書き保証ケース文書, カバレッジ絶対主義

**Defeater（反証疑念）**:
**Assurance 2.0 / Eliminative Induction** において、「定義した **Anchor** と **Metamorphic Relation (MR)** をすべて満たしてもなおユーザーが損をする壊れ方（モデルと現実の乖離やオラクル基準自体の不備）」を指摘する反証仮説。`High` リスク項目で洗い出しが必須となり、**Gate 2** で消去または不完全さ受容を決裁する。
_Avoid_: 不具合チケット, テスト失敗ログ, カバレッジ不足

**Accepted Incompleteness / Waiver（不完全さ受容・Waiver 台帳）**:
モデルの捨象前提や意図的に検証を見送った未検証領域を隠蔽せず、第一級の **Tier 1** データとして明示管理・合意する台帳。単なる除外リストではなく **`revisitAt`**（再評価期限）と代替安全網の記載を必須とし、**Gate 4** で合意される。
_Avoid_: 無期限スキップ, テスト除外リスト, 未対応放置

**`revisitAt`（再評価期限）**:
**Accepted Incompleteness / Waiver** 台帳の各項目に必須で設定する有効期限。期限到来時には **Gate 1** での自動警告および **Drift Check** の4層風化防止トリガーにより再検討を強制する。
_Avoid_: 任意の目安日, 期限なし例外

---

## 形式仕様モデリングと3つの設計モード

**Declarative Formal Model / Expression AST（宣言的形式ルール AST）**:
任意の実行コードを排し、変数軸・前提制約・仕様ルール関数・ヘルパー式・**Anchor**・**Metamorphic Relation (MR)** を宣言的に記述する **Tier 1** 抽象構文木スキーマ。SMT ソルバ（Z3）へ決定論コンパイルされ、仕様の隙間（`SAT`）・衝突（`UNSAT`）・曖昧さ（`f1≠f2`）・死んだルール（到達不能条件）の静的検証と、出力が切り替わる境界反転ペア（`out(x1) ≠ out(x2)`）の自動逆算に用いる。
_Avoid_: 実行可能テストスクリプト, 手続き型モデルコード

**Anchor（基底ケース）**:
**Declarative Formal Model / Expression AST** において、すべての入力に定数を返すような退化解（例：`f(x) = 0`）を排除し仕様の基準点をピン留めする2〜3点の具体入出力例。**Metamorphic Relation (MR)** と組み合わせて仕様空間を一意に拘束する。
_Avoid_: 網羅テストケース一覧, ランダム入力サンプル

**Metamorphic Relation (MR)（メタモルフィック関係）**:
複数の入力と出力の間で常に成り立つべき不変の関係式（1機能あたり3〜5本）。個別期待値の列挙に頼らず入力空間全体を拘束し、**Anchor** と併用することで仕様矛盾や境界跨ぎの逆転バグを検出する。
_Avoid_: 個別期待値アサーション, 出力スナップショット

**Three Design Modes（3つの設計モード）**:
テスト設計において対象仕様の性質に応じて同一のトレーサビリティグラフ上で並走させる3つの設計アプローチ。論理・数値規則向けの **`formal-z3-mr`**（形式・代数モード）、画面遷移・多因子設定向けの **`structured-model`**（構造モデルモード：状態遷移表・デシジョンテーブル・組合せモデル）、UX・レイアウト・実機 OS 割り込み・AI 応答等の定性領域向けの **`exploratory-sbtm`**（定性・探索モード）からなる。
_Avoid_: 単一設計技法, 排他的テストフェーズ

**SBTM（Session-Based Test Management：セッションベーステスト管理）**:
**`exploratory-sbtm`** モードで用いる探索的テストの計画・実行・記録管理手法。狙い・時間枠・**FEW HICCUPPS** 観点を定めたチャーター単位で実行して1周ごとにリアルタイム探索メモを追記し、時間枠 50% 未満で完了した場合は **`evidence-auditor`** の監査対象として根拠記載を要する。
_Avoid_: アドホックテスト, 記録なきフリーテスト

**PROOF**:
探索的テストの実行結果や気づきを体系的に記録・報告するために、**SBTM** チャーターおよび非機能チェックリストと併用する探索記録フレームワーク。
_Avoid_: 自由記述メモ

**FEW HICCUPPS**:
仕様書に明文化されていない暗黙の期待や不具合の兆候を見抜くために、**SBTM** チャーターの観点設計へ組み込む探索的テスト向けオラクル発見ヒューリスティクス群。
_Avoid_: 仕様書照合のみのチェックリスト

**Question (`Q-*`)（仕様裁定質問）**:
仕様の未定義・曖昧さ、Z3 が検出した隙間（`SAT`）・衝突（`UNSAT`）、または **Neutral Observation** で得られた事実と期待の齟齬について、AI の推測補完を避けて人間の裁定を仰ぐ **Tier 1** の1件1ファイル質問記録。
_Avoid_: AI の仮定メモ, 未確認前提

**No-Bypass Traceability（中間層素通り禁止トレーサビリティ）**:
要求（`REQ`）・仕様（`SPEC`）・リスク・設計モデル・テスト実行・欠陥・**Decision Record** を途切れなく接続するトレーサビリティグラフの規律。中間層を素通りして根拠のないテストケースや合否判定を作ることを禁じる。
_Avoid_: 要件とテストコードの直接紐づけのみ

---

## オラクル保全・敵対的監査・自己検証プロトコル

**Circular Oracle（循環オラクル）**:
既存実装コードやその実行出力を無批判に正解（テストオラクル）とみなしてテスト期待値や合否判定を構成してしまうアンチパターン。実装側と検証側が誤った仕様解釈を共有する「AI 同士の共倒れ」を引き起こすため厳禁とする。
_Avoid_: 現状実装の正解化, 実装ベース期待値

**Neutral Observation（中立事実観察：`observe-behavior`）**:
実装先行で仕様が不明確な既存システムに対し、合否判定権限や期待値・**Anchor**・**Metamorphic Relation (MR)** の確定権限を持たない専用ロール `observe-behavior` が実機挙動を非合否の事実比較表として観察記録する活動。記録は **Question (`Q-*`)** として人間の裁定へ渡し、**Circular Oracle** を隔離・防止する。
_Avoid_: 既存挙動からの期待値自動生成, 実機ベース合格判定

**Maker-Checker Separation（Maker-Checker 分離）**:
成果物を作成するスキル（Maker）と、その妥当性を検証する監査ロール（Checker）を別コンテキストに厳格分離して自己承認バイアスを断つガバナンス原則。対象別に **`redteam-auditor`**・**`script-auditor`**・**`evidence-auditor`** の3種の独立敵対的チェッカーを配置する。
_Avoid_: 同一コンテキストでのセルフレビュー

**`redteam-auditor`**:
**Maker-Checker Separation** に基づき別コンテキストで起動され、**Gate 1**（リスク見落とし・過小 **Tailoring**）および **Gate 2**（**Anchor**・**Metamorphic Relation (MR)** の現実乖離＝**Defeater** や状態軸漏れ）を敵対的に監査するチェッカーロール。
_Avoid_: 作成側スキルによるリスク自己確認

**`script-auditor`**:
**Maker-Checker Separation** に基づき別コンテキストで起動され、自動テストコード内の **Circular Oracle**、`e2e.com` の `agent.assert()` 混入、複数操作丸投げの `agent.act()`、および境界弁別力のない弱い `expect()` を監査するチェッカーロール。
_Avoid_: テスト作成者によるコード自己監査

**`evidence-auditor`**:
**Maker-Checker Separation** に基づき別コンテキストで起動され、**Gate 4** 前に高リスク Pass の実測値証跡、**SBTM** 時間枠 50% 未満完了時の根拠記載（手抜き防止）、および機密情報混入の有無を監査するチェッカーロール。
_Avoid_: 実行結果件数のみの機械確認

**Two-Stage Self-Verification Loop（二段自己検証ループ）**:
すべての作成スキルが草案を人間ゲートへ提出する前に標準実行する、最大3回 × 2段階の反復改善プロトコル。内側ループ（最大3回：スキーマ検証と Z3 CEGIS 検算による式 AST 翻訳ミスの自己修復）と、外側ループ（最大3回：**Maker-Checker Separation** による敵対的チェッカー監査と `P0`/`P1` 指摘修正；3往復未収束またはドメイン解釈対立時は両論併記で人間ゲートへエスカレーション）で構成される。
_Avoid_: ワンショット生成, 無制限自己修復ループ

**Spec Fabrication Breaker（仕様捏造ブレーカー）**:
**Two-Stage Self-Verification Loop** の内側ループで、検出エラーが AI の式 AST 翻訳ミスではなく仕様書自体の矛盾（`UNSAT`）や未定義の隙間（`SAT`）であると判明した瞬間に自己修復ループを即時停止する安全機構。AI による勝手な仕様補完を防ぎ、**Question (`Q-*`)** または **Gate 2** の人間裁定へ確実に引き渡す。
_Avoid_: 自動推測補完, サイレントフォールバック

---

## 鮮度管理と継続メンテナンス

**Stale Propagation（`stale` 自動伝播）**:
上流の **Tier 1** ファイル（仕様・**Anchor**・**Metamorphic Relation (MR)** 等）が1文字でも変更され **Decision Record** の承認時 SHA-256 ハッシュと不一致になった際、下流の **Tier 2** 生成物と承認状態を自動的に `stale`（失効）へ降格させる仕組み。再検算と差分確認が完了するまで **Gate 4** の通過を禁止し、実行中の発生は **Gate 3** の発火トリガーとなる。
_Avoid_: 手動レビュー更新待ち, 期限警告のみ

**Drift Check（ドリフト検査と4層風化防止）**:
**`watchPaths`** 該当ソースコードが変更されたにもかかわらず対応する **Tier 1** 仕様の確認が行われていない乖離（ドリフト）、および **Accepted Incompleteness / Waiver** 台帳の **`revisitAt`** 期限到来を検知する検査。CI 依存を避けるため、①エージェント Hook、②ローカル Git Hook（`pre-push`）、③UI / `status` 起動時、④リモート CI（`pr-check`）の4層風化防止トリガーすべてで同一検査を実行する。
_Avoid_: CI 専用チェック

**`watchPaths`（監視対象パス）**:
各機能の **Tier 1** 定義に宣言する、対応プロダクションコードのパスパターン群。**Drift Check** がコード変更と仕様の乖離を検知するための紐づけ基準となる。
_Avoid_: リポジトリ全体スキャン対象

---

## 実行統制・証跡封印・欠陥と還流

**Two-Layer Production Protection（二段の本番環境遮断）**:
テスト実行前の `preflight` による設定ファイル・環境変数接続先 URL の静的検査（`project.yaml` の `allowedEnvironments` 外を遮断）と、3プラットフォーム別 `PreToolUse` Hook によるシェル・ブラウザ・`adb` 等の実行前ブロックの二段構造で本番環境および許可外環境を保護するハードガードレール。
_Avoid_: 人間の目視 URL 確認のみ

**CanonicalResult（正規化テスト実行結果）**:
`Vitest`・`Playwright`・`e2e.com` 等の異なるテストランナー出力 JSON を統一表現へ正規化した結果レコード。実行環境キー（`envKey`）に加え、**Execution Mode (`executionMode`)**、ライブ LLM 呼び出し回数 `modelCalls`、および **Runner Infrastructure Failure (`runner_infra`)** 分類を保持する。
_Avoid_: ランナー固有の生ログ, 単なる Pass/Fail 件数

**Execution Mode（`executionMode`）**:
**CanonicalResult** においてテスト実行の決定論性と AI 関与度を区別する3値区分。LLM を介さない純粋な決定論実行の `deterministic`、キャッシュ済み手順を再生する `replay_cache`、実行時にライブ LLM 推論が介入した `live_llm` の3値からなる。
_Avoid_: 実行ツール名, テスト種別

**Strict Cache Verification（`--strict-cache`）**:
`e2e.com` 等の回帰実行時に、**CanonicalResult** の `modelCalls > 0`（UI 変化によるキャッシュミスをライブ LLM が自動迂回して見かけ上 Pass にする暗黙自己修復／Silent Workaround）を無条件 Pass にせず、**Gate 3** 発火または要確認 Fail へ倒す統制ルール。
_Avoid_: ライブ自己修復 Pass, ベストエフォート回帰

**Runner Infrastructure Failure（`runner_infra`）**:
テスト対象システムの欠陥ではなく、外部 API 障害やテスト実行基盤側の障害に起因する失敗を分離する **CanonicalResult** 上の分類（ステータスは `blocked`）。連続障害時は **Gate 3** の発火トリガーとなる。
_Avoid_: プロダクト欠陥, テスト Fail

**Sealed Run（マイルストーン封印ラン）**:
日常の PR CI 実行とは分離し、マイルストーン・出荷判定（**Gate 4**）の証跡として Git リポジトリの `runs/RUN-*/` 配下へ改ざん検知可能に封印保存する実行記録。**CanonicalResult** 集計（`summary.json`）、実行メタデータ（`run-info.json`）、および封印ハッシュ **`manifest.sha256`**（大容量動画・トレースは外部ストレージ URI と SHA-256 を参照記録）で構成される。
_Avoid_: 日常 PR CI ログ, 一時実行キャッシュ

**Log Sanitization（ログ機密サニタイズ）**:
実行証跡やモバイルログ（Android `adb logcat --pid`、Gboard クリップボード履歴、iOS `simctl log` 等）から JWT・Bearer トークン・Cookie・API キー等の機密情報を除去し、証跡への機密混入を自動検査する保護プロセス。
_Avoid_: 手動ログ目視マスキング

**9-State Defect Lifecycle（9状態欠陥ライフサイクル）**:
検証・探索で発見された欠陥（`BUG-*`、**Tier 1** の1件1ファイル資産）を、重要度（`Severity`）・優先度（`Priority`）・**ODC** 分類（`Source` / `Trigger`）と紐づけて追跡する9段階の状態管理モデル（具体的な9状態の列挙値と遷移規則は後続仕様で定義）。
_Avoid_: 2値ステータス（Open/Closed のみ）

**ODC（Orthogonal Defect Classification：直交欠陥分類）**:
Chillarege の理論に基づき、欠陥および本番流出バグを **`Source × Trigger`** の直交2軸で分類・集計するプロセス評価手法。**Gate 4** でのテストプロセス改善判断および **Shift-Right Escape Feedback** の盲点分析に用いる（`Source` と `Trigger` の具体的な列挙値は後続仕様で定義）。
_Avoid_: 自由記述の根本原因メモ

**Shift-Right Escape Feedback（本番・後工程流出還流：`record-escape`）**:
リリース後に本番または後工程で発覚した流出バグを **Accepted Incompleteness / Waiver** 台帳と自動照合し、原因を2系統へ峻別して上流へ還流する仕組み。受容済み不完全さ領域での発生は「既知トレードオフの顕在化」としてプロセス失敗と区別して記録し、検証済み主張領域からの流出は「オラクルまたはプロセスの盲点」として **ODC**（`Source × Trigger`）を記録した上で該当機能の **Tier 1** へ **Anchor** または **Metamorphic Relation (MR)** を1行追加して **Tier 2** を一括再生成する。
_Avoid_: 単発ホットフィックス記録, 障害報告書止まり

---

## 混同しやすい用語との区別

| 対比ペア | 明確な境界と違い |
|---|---|
| **Tier 1** vs **Tier 2** | **Tier 1** は人間が判断・保守する正本（1機能数十行）。**Tier 2** は **Tier 1** から機械導出される成果物であり、手動編集・レビュー対象外で常に再生成可能。 |
| **Anchor** vs **Metamorphic Relation (MR)** vs **Defeater** | **Anchor** は退化解を排除する2〜3点の具体入出力例、**MR** は入力空間全体を拘束する3〜5本の関係式、**Defeater** はその **Anchor**＋**MR** 基準自体が現実と乖離していないかを疑う反証仮説。 |
| **Defeater** vs **Accepted Incompleteness / Waiver** | **Defeater** は **Gate 2** で提起する「基準への反証疑念」。消去できない、あるいは意図的に見送る領域を **`revisitAt`** と代替安全網付きで明示合意する台帳が **Accepted Incompleteness / Waiver**。 |
| **Gate 1 / 2 / 4** vs **Gate 3** | **Gate 1 / 2 / 4** は計画・設計・出荷の節目で必ず通る決裁ゲート。**Gate 3** は実行中の4種異常トリガー発火時のみ起動し、平常時は停止しない。 |
| **Shift-Left Brief (Track 1)** vs **システム検証テストウェア (Track 2)** | Track 1 は開発層（中流）へ一方通行で渡す検証指針（二重管理なし）。Track 2 は `veridia` 直轄で下流ブラックボックス検証を実行するテストウェア。 |
| **Neutral Observation (`observe-behavior`)** vs **Circular Oracle** | **Neutral Observation** は合否権限を持たず事実比較表のみを作り **Question (`Q-*`)** へ渡す安全な隔離活動。既存実装出力をそのまま期待値・正解にしてしまうのが禁止対象の **Circular Oracle**。 |
| **Stale Propagation (`stale`)** vs **Drift Check (`watchPaths`)** | **Stale Propagation** は **Tier 1** 自体の変更により既存の **Decision Record** ハッシュが失効する内部整合性機構。**Drift Check** はプロダクションコード変更に対する **Tier 1** 未更新や **`revisitAt`** 期限到来を4層で検知する外部風化防止機構。 |
| **Execution Mode (`live_llm`)** vs **`runner_infra`** | `live_llm`（`modelCalls > 0`）はキャッシュミス時の AI 自動迂回であり **`--strict-cache`** 下で回帰隠蔽を防ぐため **Gate 3** / 要確認 Fail へ倒す対象。**`runner_infra`** は対象システム外の基盤・API 障害であり `blocked` へ分離する。 |
| **Sealed Run** vs 日常の PR CI 実行 | **Sealed Run** はマイルストーン・出荷判定（**Gate 4**）の証跡として `runs/RUN-*/` と **`manifest.sha256`** で Git 封印する記録。日常 PR CI 実行は Git へ封印せず CI Artifacts 側で扱う。 |
| **受容済み領域での流出** vs **検証済み主張領域からの流出** | **Shift-Right Escape Feedback** における峻別基準。前者は既知トレードオフの顕在化（次サイクルの受容閾値見直し対象）、後者はオラクル／プロセス盲点（**ODC** 記録＋**Tier 1** への **Anchor**/**MR** 1行追加対象）。 |
