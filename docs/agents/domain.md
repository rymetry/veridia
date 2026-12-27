# Domain Docs

エンジニアリング系スキルがコードベース探索時にドメインドキュメントを参照するためのルール。このリポジトリは **`single-context`** 構成を採用する。

## Before exploring, read these

- リポジトリルートの **`GLOSSARY.md`**
- **`docs/adr/`**（作業対象領域に関係する ADR が存在する場合）

対象ファイル・ディレクトリが未作成であっても**黙って続行する**（不在を警告したり、事前の作成を求めたりしない）。用語や設計判断が確定したタイミングで `/domain-modeling`（`/grill-with-docs`・`/improve-codebase-architecture` 経由を含む）により遅延作成・更新する。

## File structure

Single-context 構成:

```text
/
├── GLOSSARY.md
├── docs/
│   ├── adr/
│   │   ├── 0001-example-decision.md
│   │   └── ...
│   └── architecture/
│       └── overview.md
└── packages/
```

## Use the glossary's vocabulary

Issue タイトル・仕様・リファクタリング提案・仮説・テスト名などでドメイン概念を指すときは、[GLOSSARY.md](../../GLOSSARY.md) に定義された用語を使い、同ファイルで `_Avoid_` とされた同義語へ揺らさない。

必要な概念が未定義の場合は、不要な新語を作っていないか再検討するか、真に不足している概念として `/domain-modeling` 向けに記録する。

## Flag ADR conflicts

既存の ADR と矛盾する提案や実装を行う場合は、黙って上書きせず明示的に指摘する。

> _Contradicts ADR-0007 (event-sourced orders), but worth reopening because…_
