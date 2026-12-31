# Veridia Domain Glossary

`veridia`（統合ソフトウェア品質管理 × ニューロシンボリック価値判断基盤）の正本ドメイン用語集である。後続の仕様策定（`/to-spec`）およびチケット分割（`/to-tickets`）において、語彙・境界・不変条件を統一する目的で [マスター計画書](docs/plans/2026-12-27-veridia-architecture-and-plan.md) に厳格準拠して定義する。

> 本用語集はマスター計画書で確定しているドメイン概念のみを定義する。計画書に列挙されていない具体的な状態名・分類値・詳細閾値は推測せず、後続仕様で確定する旨を明記する。

---

## アーキテクチャ境界とデータ層

**Tier 1（人間の判断正本）**:
人間が判断し保守する正本。価値・リスク・配分、要求と根拠、モデル・チャーター、質問・回答、欠陥、台帳、決裁を機能またはイベント単位でまとめる。固定の行数制限は設けない。
_Avoid_: 手動テストケース集, テスト仕様書一式, マスターテストリスト

**Tier 2（機械導出レイヤ）**:
Tier 1 から機能 ID ごとに導出する公開証明・開発ブリーフ・シナリオ表。入力と出力を照合し、手動編集せず再生成する。任意診断の実行結果は含まない。
_Avoid_: 手動保守ケース, 編集可能テスト仕様

**Three-Layer Sandwich Architecture（3層サンドイッチ構造）**:
品質検証の責務を「上流（`veridia` による言語非依存の仕様検算・価値判断・Shift-Left 引き渡し）」「中流（開発リポジトリ側のコード内部単体・結合・PBT・変異テスト）」「下流（`veridia` 直轄の実環境ブラックボックス検証・探索・証跡封印・出荷決裁）」の3層へ分離するエコシステム境界モデル。`veridia` は上流と下流を担い、中流のテスト実行エンジンは自作せず既存開発ツールへ委ねる。
_Avoid_: オールインワンテスト基盤, 単層統合ランナー

**Dual-Track（デュアルトラック）**:
Gate 2 または一括承認後の責務を分ける。Track 1 は開発層へ検証指針を一方通行で渡し、Track 2 は `veridia` が実環境でのブラックボックス検証と探索を担う。
_Avoid_: 開発テストの双方向同期

**Dual-Emit（デュアルエミット）**:
承認済みの同じ構造化ケースから人間向けのシナリオと機械向けの検証データを導出する。入力・期待値・適用前提・要求との対応を出力ごとに解釈し直さない。Phase 1 の `emit` では共通の `CASE-*` をシナリオ表と開発ブリーフに使う。
_Avoid_: 出力ごとの期待値の再計算

**Shift-Left Brief（Shift-Left 開発ブリーフ）**:
開発層に一方向で渡す Markdown。確定した法則と適用範囲、境界、代替検証、承認済みの受容を示し、選択したターゲットに応じてコード例を添える。
_Avoid_: 開発テスト同期ファイル, 共有テスト仕様書

**Thin Plugin（シンプラグイン）**:
ローカル `stdio` MCP サーバーや常駐デーモンを全面排除し、単一 CLI 呼び出しに統一して Claude Code / OpenAI Codex / Google Antigravity の3プラットフォームへ配布する軽量プラグイン。スキル・独立ロール・オンデマンドガイド・常時ルール・プラットフォーム別 Hook アダプターで構成される。
_Avoid_: MCP サーバー, 常駐デーモン, バックグラウンドエージェント

---

## 4ゲート価値判断と Assurance 2.0

**Gate 1（計画・テーラリングゲート）**:
価値・EXIT 基準、要求とリスク、Tailoring、検証配分と一意性の保証方針を人間が決める計画決裁。計画質問と台帳を確認し、設計完成や証明は要求しない。必須から任意への変更には理由・失う保証・代替策と再承認が必要。
_Avoid_: テスト計画書レビューのみ, 形式チェック

**Gate 2（仕様・オラクル妥当性ゲート）**:
原要求・回答と設計の対応を `review` で確認し、仕様とオラクルの妥当性を決裁する。4軸は独立に判定する。一括は全要求 Low かつ非 formal-critical に限る。Gate 2・一括では formal-critical または formal-z3-mr 利用時に証明、High の各要求に最低1件の Defeater と、その要求に紐づく全件の裁定を要する。独立監査は Gate 1 では formal-critical、Gate 2・一括では formal-critical、standard-e2e、Medium 以上の exploratory-first で必須。任意でも実施済みの監査の重大指摘を無視しない。
_Avoid_: テストケース全件目視レビュー

**Gate 3（モニタリング＆動的制御ゲート）**:
テスト実行中に異常トリガーが発火したときのみ起動し、継続・スコープ変更・探索チャーター追加・上流差し戻し・環境中断を判断する動的制御ゲート（平常時は停止しない）。自動発火トリガーは①上流承認の失効、または実行中の `allowedEnvironments` 変更に伴う実行許可の再評価、②中断基準ヒット／**Runner Infrastructure Failure (`runner_infra`)** 連続障害、③リスク予測と乖離した欠陥集中、④`e2e.com` 回帰でのライブ LLM 自己修復（`modelCalls > 0`）発生の4種である。
_Avoid_: 常時停止ゲート, 定例進捗会議

**Gate 4（完了・不完全さ受容・ODC評価ゲート）**:
出荷・マイルストーン判定時に最終決裁を行うゲート。**Accepted Incompleteness / Waiver** 台帳と **`revisitAt`** の合意、構造化 **EXIT Criteria**・**`evidence-auditor`** 監査・**Assurance 2.0 / Eliminative Induction** の自動合成サマリーに基づく出荷可否（`Go` / `Conditional-Go` / `No-Go`）の決裁、および **ODC** 分析による次サイクルへのプロセス改善判断を行う。
_Avoid_: カバレッジ数値だけの出荷判定

**Value Profile（価値プロファイル）**:
プロジェクトにおいて「どの失敗を最悪とみなすか」を定義する価値ルーブリック。**Gate 1** で **Tier 1** に確定され、リスク評価の影響度（`impact`）と検証投資の優先配分の判断根拠となる。
_Avoid_: 汎用優先度ラベル, 単なる重要度タグ

**Asymmetric Risk Safeguard（非対称リスク安全弁）**:
積が12以上なら High、6以上なら Medium、それ未満は Low を基本とし、impact 5 は確率1で最低 Medium、2以上で High とする安全弁（#35 で移行）。確率1の根拠を確認し、実効水準の手動引き下げは禁止する。
_Avoid_: 単純乗算リスクスコア

**Tailoring（テーラリング）**:
対象システムや機能のリスク特性に応じて検証プロセスの強度を選択する仕組み。**Gate 1** で `formal-critical` / `standard-e2e` / `exploratory-first` / `light-brief` の4プロファイルから選択する。プロファイルと形式化の対象要求は別に指定する。
_Avoid_: テスト省略, 品質基準の緩和

**Risk-Proportionality Principle（リスク比例原則）**:
High を含む light-brief は拒否する。最高実効リスクが Medium で light-brief の場合に限り、対象要求・軽量化理由・見送り範囲・代替検証を計画に必須とする。この組み合わせで impact=5 の要求には、その要求を覆う `scope: plan` の承認済み・期限内の `INC-*`（代替安全網・`revisitAt` 付き）を機械的に要求する。他の見送りの重要性は人間・監査者が判断し、重要なら同様に受容を記録する。全要求 Low でも formal-critical は一括決裁不可。
_Avoid_: 全機能一律フル検証

**EXIT Criteria（EXIT 基準）**:
テスト完了および出荷可否を客観判定するために **Gate 1** で承認される、構造化された S.M.A.R.T. 終了基準。**Gate 4** で実測メトリクスと機械突合される。
_Avoid_: 曖昧な完了感, 単純カバレッジ目標のみ

**Decision Record（決裁記録）**:
人間の決裁ごとに `qa/decisions/` へ一意に保存する記録。承認時は `--review-hash` で確認した入力・監査・証明に束縛し、個別 Gate 2 は前提 Gate 1 の ID も持つ。差し戻しではハッシュは任意。本人性はハッシュからは分からない。決裁と根拠を CODEOWNERS・ブランチ規則で保護し、PO と QA の両者が必要なら別々に強制する。 Gate 2・一括は確認したコードの基準点、Gate 1・一括は対象と保証方針を保存する。一括から個別 Gate 2 承認へ移るには新しい個別 Gate 1 承認を要する。
_Avoid_: チャット上の口頭承認, 議事録メモ

**Assurance 2.0 / Eliminative Induction（消去帰納法）**:
「カバレッジ 100% ＝完全」という錯覚を排し、**Defeater** の体系的消去と **Accepted Incompleteness / Waiver** の明示によって妥当性を根拠づける品質保証枠組み（ISO/IEC/IEEE 15026-2 準拠）。肯定側の保証論証ツリーはトレーサビリティグラフ・Z3 証明・実行結果から 100% 自動合成し、手書き文書保守を発生させない。
_Avoid_: 手書き保証ケース文書, カバレッジ絶対主義

**Defeater（反証疑念）**:
**Assurance 2.0 / Eliminative Induction** において、「定義した **Anchor** と **Metamorphic Relation (MR)** をすべて満たしてもなおユーザーが損をする壊れ方（モデルと現実の乖離やオラクル基準自体の不備）」を指摘する反証仮説。`High` の要求ごとに最低1件を挙げ、**Gate 2** で消去または不完全さ受容を決裁する。同一 High に対する疑念は全件を裁定する。Medium / Low のみに関する未裁定は警告とする。
_Avoid_: 不具合チケット, テスト失敗ログ, カバレッジ不足

**Accepted Incompleteness / Waiver（不完全さ受容・Waiver 台帳）**:
モデルの捨象前提や意図的に検証を見送った未検証領域を隠蔽せず、第一級の **Tier 1** データとして明示管理・合意する台帳。単なる除外リストではなく **`revisitAt`**（再評価期限）と代替安全網の記載を必須とし、計画上の見送りは Gate 1、設計の残余リスクは Gate 2 で受容し、出荷時に Gate 4 で改めて評価する。
_Avoid_: 無期限スキップ, テスト除外リスト, 未対応放置

**`revisitAt`（再評価期限）**:
台帳の再評価期限。proposed / approved は期限到来時点から警告し、関連する承認を止める。closed は期限対象外。未採用の提案は閉じる。
_Avoid_: 任意の目安日, 期限なし例外

---

## 形式仕様モデリングと3つの設計モード

**Declarative Formal Model / Expression AST（宣言的形式ルール AST）**:
型付き入力・前提・ルール・ヘルパー・Anchor・MR を表す宣言的な式木。整数リテラルは安全整数、中間値は任意精度、安全域外の結果は正規化した十進文字列で交換する。SMT-LIB の Euclidean `div` / `mod`（−3 と 2 なら商 −2、余り 1）を使う。定数ゼロは起動前、動的なゼロは前提と分岐・呼出経路を満たす到達可能な箇所で拒否する。`forall` の別名は型付き軸を参照し、各入力に範囲と前提を継承する。ヘルパーは純粋・非再帰・非循環、任意コードは評価しない。ルールは順不同で、重複成立は同じ出力の場合だけ許す。
_Avoid_: 実行可能テストスクリプト, 手続き型モデルコード

**Anchor（基底ケース）**:
対象関数の具体的な入力と期待値。退化解を制約するが、単独で一意性は保証しない。1点以上、上限なし。目安は2〜3点。
_Avoid_: 網羅テストケース一覧, ランダム入力サンプル

**ルール到達代表点（`rule_representative`）**:
Anchor と境界ペアが覆っていない到達可能な仕様ルールについて、決定論的に選ぶ入力とルール由来の期待出力。未導出の範囲を明示する。仕様ルールに到達する入力例であり、実装の分岐網羅や業務上の正しさは保証しない。
_Avoid_: 実装の分岐網羅率、独立した Anchor

**Metamorphic Relation (MR)（メタモルフィック関係）**:
有効な入力組の間で成り立つべき関係式。前提と `where` を満たす組がない `vacuous_mr` と、実際に関係を破る `mr_violation` を分ける。Anchor と MR は各1件以上、上限なし。目安と正常系フィクスチャは Anchor 2〜3点・MR 3〜5本。2点未満または3本未満では `review` と `redteam-auditor` が不足の理由と残るリスクを明示確認し、目安未満だけで失格にしない。
_Avoid_: 個別期待値アサーション, 出力スナップショット

**Three Design Modes（3つの設計モード）**:
テスト設計において対象仕様の性質に応じて同一のトレーサビリティグラフ上で並走させる3つの設計アプローチ。論理・数値規則向けの **`formal-z3-mr`**（形式・代数モード）、画面遷移・多因子設定向けの **`structured-model`**（構造モデルモード：状態遷移表・デシジョンテーブル・組合せモデル）、UX・レイアウト・実機 OS 割り込み・AI 応答等の定性領域向けの **`exploratory-sbtm`**（定性・探索モード）からなる。 対象は要求単位で割り当て、未配分を検出する。
_Avoid_: 単一設計技法, 排他的テストフェーズ

**SBTM（Session-Based Test Management：セッションベーステスト管理）**:
**`exploratory-sbtm`** モードで用いる探索的テストの計画・実行・記録管理手法。狙い・時間枠・**FEW HICCUPPS** 観点を定めたチャーター単位で実行する。1周ごとの探索メモは承認済みチャーターを変えずに実行記録へ残し、時間枠 50% 未満で完了した場合は **`evidence-auditor`** の監査対象として根拠記載を要する。

`qa/exploratory/*.md` は既存チャーターの互換パス。SBTM 探索実行記録は Phase 2 で別ディレクトリに分け、名称はその時点で決める。Sealed Run は別の成果物で、Phase 2 に `qa/runs/RUN-*/` の2階層へ対応し、レイアウト・走査・索引・属性（qa 基準の `/runs/** -text`）を移行する。
_Avoid_: アドホックテスト, 記録なきフリーテスト

**PROOF**:
探索的テストの実行結果や気づきを体系的に記録・報告するために、**SBTM** チャーターおよび非機能チェックリストと併用する探索記録フレームワーク。
_Avoid_: 自由記述メモ

**FEW HICCUPPS**:
仕様書に明文化されていない暗黙の期待や不具合の兆候を見抜くために、**SBTM** チャーターの観点設計へ組み込む探索的テスト向けオラクル発見ヒューリスティクス群。
_Avoid_: 仕様書照合のみのチェックリスト

**Question (`Q-*`)（仕様裁定質問）**:
仕様の隙間・衝突、空虚な条件、未裁定の仮定などを人間に確認し、回答と根拠を残す Tier 1 の質問。再裁定では `review` または `answer` が示す現在版 `answerHash` を照合する。存在検査は SAT が正常、反例探索は SAT が違反。実行異常や未証明を仕様欠陥と断定しない。
_Avoid_: AI の仮定メモ, 未確認前提

**No-Bypass Traceability（中間層素通り禁止トレーサビリティ）**:
要求（`REQ`）・仕様（`SPEC`）・リスク・設計モデル・テスト実行・欠陥・**Decision Record** を途切れなく接続するトレーサビリティグラフの規律。中間層を素通りして根拠のないテストケースや合否判定を作ることを禁じる。要求ごとに `allocation.formalZ3Mr`、`designModes[].requirements`、`formalModel` の対象と実際のルール・検査を照合する。原文・回答 ID とルール、Anchor、MR を双方向に追え、明言と解釈を区別できるようにする。未配分・孤立・過大な保証表示を検出し、非形式部分は見送り理由と代替経路（構造・探索・開発層など）を示す。全要求の形式化は強制しない。

`requirements[]` の出典・版・原文は既存データを読める任意項目。Tier 1 に記録した内容の追加・変更・削除を追跡し、外部取得は行わない。`formal-z3-mr` 対象要求だけは追跡不足なら承認用ハッシュを発行しない。非形式要求は記載分を表示・束縛し、欠落は注意に留める。混在時も要求単位で判定する。light-brief でも形式化した要求は例外にしない。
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
作成者と別のコンテキストで原要求と人間回答を先に読み、独立期待値・未記載点を記録してからモデルと突合する監査者。Anchor・MR の目安未満も確認する。CLI は記録と計算過程を表示し、未記載の意味を推定しない。 Gate 1 ではリスクの見落としと過小な Tailoring も監査する。
_Avoid_: 作成側スキルによるリスク自己確認

**`script-auditor`**:
**Maker-Checker Separation** に基づき別コンテキストで起動され、自動テストコード内の **Circular Oracle**、`e2e.com` の `agent.assert()` 混入、複数操作丸投げの `agent.act()`、および境界弁別力のない弱い `expect()` を監査するチェッカーロール。
_Avoid_: テスト作成者によるコード自己監査

**`evidence-auditor`**:
**Maker-Checker Separation** に基づき別コンテキストで起動され、**Gate 4** 前に高リスク Pass の実測値証跡、**SBTM** 時間枠 50% 未満完了時の根拠記載（手抜き防止）、および機密情報混入の有無を監査するチェッカーロール。
_Avoid_: 実行結果件数のみの機械確認

**Two-Stage Self-Verification Loop（二段自己検証ループ）**:
内側の機械検算は最大3回、必要な外側独立監査は最大3回。監査から修正へ戻ると内側は1から再開する。解釈対立は重大指摘数にかかわらず両論併記で人間へ渡す。提出可能と承認済みを分ける。
_Avoid_: ワンショット生成, 無制限自己修復ループ

**Spec Fabrication Breaker（仕様捏造ブレーカー）**:
自動修正を構文・型、または要求 ID と原文抜粋に基づく翻訳修正に限り、根拠のない補完は初回から止める仕組み。必須検算の実行異常と未証明はそれぞれ別理由で停止する。
_Avoid_: 自動推測補完, サイレントフォールバック

---

## 鮮度管理と継続メンテナンス

**Stale Propagation（`stale` 自動伝播）**:
入力集合・値・前提決裁の変更に応じて関連する判断と派生物を失効させる仕組み。Gate 1 は計画部分を正規化し、設計承認と公開証明は関連する Q / INC・チャーターを含む生バイトとパスに束縛する。プロジェクト設定はセクション単位で扱い、環境許可は実行層に分ける。
_Avoid_: 手動レビュー更新待ち, 期限警告のみ

**Drift Check（ドリフト検査と4層風化防止）**:
**`watchPaths`** 該当ソースコードが変更されたにもかかわらず対応する **Tier 1** 仕様の確認が行われていない乖離（ドリフト）、および **Accepted Incompleteness / Waiver** 台帳の **`revisitAt`** 期限到来を検知する検査。CI 依存を避けるため、①エージェント Hook、②ローカル Git Hook（`pre-push`）、③UI / `status` 起動時、④リモート CI（`pr-check`）の4層風化防止トリガーすべてで同一検査を実行する。 旧・新 watchPaths の和集合を用いる。温キャッシュでの `<30ms` は計測目標。
_Avoid_: CI 専用チェック

**`watchPaths`（監視対象パス）**:
各機能の **Tier 1** 定義に宣言する、対応プロダクションコードのパスパターン群。`review`・承認時の `decide`・`drift-check` は旧・新パターンの和集合を使い、`qa/` と `.veridia/` を除く。パスと内容を照合する。Git 管理下では初回コミット前も Git 保存形式、非 Git と確認できた場合は生バイトを使う。方式が変われば再確認する。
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
日常の PR CI 実行とは分離し、マイルストーン・出荷判定（**Gate 4**）の証跡として Git リポジトリの `qa/runs/RUN-*/` 配下へ改ざん検知可能に封印保存する実行記録。**CanonicalResult** 集計（`summary.json`）、実行メタデータ（`run-info.json`）、および封印ハッシュ **`manifest.sha256`**（大容量動画・トレースは外部ストレージ URI と SHA-256 を参照記録）で構成される。
_Avoid_: 日常 PR CI ログ, 一時実行キャッシュ

**Log Sanitization（ログ機密サニタイズ）**:
実行証跡やモバイルログ（Android `adb logcat --pid`、Gboard クリップボード履歴、iOS `simctl log` 等）から JWT・Bearer トークン・Cookie・API キー等の機密情報を除去し、証跡への機密混入を自動検査する保護プロセス。
_Avoid_: 手動ログ目視マスキング

**9-State Defect Lifecycle（9状態欠陥ライフサイクル）**:
検証・探索で発見された欠陥（`BUG-*`、**Tier 1** の1件1ファイル資産）を、重要度（`Severity`）・優先度（`Priority`）・**ODC** 分類（`Source` / `Trigger`）と紐づけて追跡する9段階の状態管理モデル（9状態と遷移規則はスキーマ予約済み。運用実装は Phase 2）。
_Avoid_: 2値ステータス（Open/Closed のみ）

**ODC（Orthogonal Defect Classification：直交欠陥分類）**:
Chillarege の理論に基づき、欠陥および本番流出バグを **`Source × Trigger`** の直交2軸で分類・集計するプロセス評価手法。**Gate 4** でのテストプロセス改善判断および **Shift-Right Escape Feedback** の盲点分析に用いる（`Source` と `Trigger` の列挙値はスキーマ予約済み。運用実装は Phase 2）。
_Avoid_: 自由記述の根本原因メモ

**Shift-Right Escape Feedback（本番・後工程流出還流：`record-escape`）**:
受容済み領域の顕在化と検証済みの主張の盲点を分けて記録する。受容条件や設計を見直し、正本変更時は影響範囲を再検算・再承認してから再生成する。
_Avoid_: 単発ホットフィックス記録, 障害報告書止まり

---

## 混同しやすい用語との区別

| 対比ペア | 明確な境界と違い |
|---|---|
| **Tier 1** vs **Tier 2** | 人間の判断正本と、そこから再生成する成果物。任意診断結果や探索実行記録は公開証明と別に扱う。 |
| **Anchor** vs **MR** vs **Defeater** | 具体入出力、入力間の関係、基準自体への反証疑念。件数の目安は十分性の保証にならない。 |
| **Defeater** vs **Accepted Incompleteness / Waiver** | **Defeater** は **Gate 2** で提起する「基準への反証疑念」。消去できない、あるいは意図的に見送る領域を **`revisitAt`** と代替安全網付きで明示合意する台帳が **Accepted Incompleteness / Waiver**。 |
| **Gate 1 / 2 / 4** vs **Gate 3** | **Gate 1 / 2 / 4** は計画・設計・出荷の節目で必ず通る決裁ゲート。**Gate 3** は実行中の上流承認失効・環境許可の再評価を第1種とする4種の異常トリガー発火時のみ起動し、平常時は停止しない。 |
| **Shift-Left Brief (Track 1)** vs **システム検証テストウェア (Track 2)** | Track 1 は開発層（中流）へ一方通行で渡す検証指針（二重管理なし）。Track 2 は `veridia` 直轄で下流ブラックボックス検証を実行するテストウェア。 |
| **Neutral Observation (`observe-behavior`)** vs **Circular Oracle** | **Neutral Observation** は合否権限を持たず事実比較表のみを作り **Question (`Q-*`)** へ渡す安全な隔離活動。既存実装出力をそのまま期待値・正解にしてしまうのが禁止対象の **Circular Oracle**。 |
| **失効** vs **ドリフト** | 前提・入力の変化による判断の無効化と、コード変更や期限を契機とする再確認を区別する。 |
| **Execution Mode (`live_llm`)** vs **`runner_infra`** | `live_llm`（`modelCalls > 0`）はキャッシュミス時の AI 自動迂回であり **`--strict-cache`** 下で回帰隠蔽を防ぐため **Gate 3** / 要確認 Fail へ倒す対象。**`runner_infra`** は対象システム外の基盤・API 障害であり `blocked` へ分離する。 |
| **Sealed Run** vs 日常の PR CI 実行 | **Sealed Run** はマイルストーン・出荷判定（**Gate 4**）の証跡として `qa/runs/RUN-*/` と **`manifest.sha256`** で Git 封印する記録。日常 PR CI 実行は Git へ封印せず CI Artifacts 側で扱う。 |
| **受容済み領域での流出** vs **検証済み主張領域からの流出** | **Shift-Right Escape Feedback** における峻別基準。前者は既知トレードオフの顕在化（次サイクルの受容閾値見直し対象）、後者はオラクル／プロセス盲点（**ODC** 記録＋**Tier 1** への 必要な修正・再承認対象）。 |
| **必須検算** vs **任意診断** | 標準8種と required の `non_unique` は全対象の通過が必要。diagnostic は独立実行し結果を公開証明に混ぜない。 |
