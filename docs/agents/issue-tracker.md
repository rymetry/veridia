# Issue tracker: GitHub

このリポジトリの Issue および仕様は GitHub Issues（`rymetry/veridia`）で管理する。すべての操作に `gh` CLI を使用する。

## Conventions

- **Create an issue**: `gh issue create --title "..." --body "..."`。複数行の本文にはヒアドキュメントを使用する。
- **Read an issue**: `gh issue view <number> --json number,title,body,labels,comments`。
- **List issues**: `gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'`（必要に応じて `--label`・`--state` を指定）。
- **Make an issue a sub-issue of a parent**: `gh issue create --parent <parent> ...`、または作成後に `gh issue edit <parent> --add-sub-issue <child>`（`gh` 2.94+）。古い `gh` では `gh api --method POST repos/<owner>/<repo>/issues/<parent>/sub_issues -F sub_issue_id=<child-db-id>`（数値データベース ID。下の **Blocking** 参照）。sub-issues が使えない場合は子 Issue 本文の先頭に `Part of #<parent>` を記載する。
- **Blocking**: GitHub ネイティブの **issue dependencies** を正とする。`gh issue create --blocked-by <n>,<n> ...` または `gh issue edit <child> --add-blocked-by <blocker>`（`gh` 2.94+）。古い `gh` では `gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`（`<blocker-db-id>` は `gh api repos/<owner>/<repo>/issues/<n> --jq .id` で得る数値 ID であり、`#number` や `node_id` ではない）。依存関係機能が使えない場合は子 Issue 本文の先頭に `Blocked by: #<n>, #<n>` を記載する。すべてのブロッカーがクローズされた時点でアンブロックとみなす。
- **Count open blockers**: `gh api repos/<owner>/<repo>/issues/<n> --jq .issue_dependencies_summary.blocked_by`（未解決ブロッカー件数のみ。`0` なら着手可能）。`gh issue view <n> --json blockedBy` はクローズ済みも含むため `--jq '[.blockedBy.nodes[] | select(.state == "OPEN")] | length'` で絞り込む。
- **Comment on an issue**: `gh issue comment <number> --body "..."`
- **Apply / remove labels**: `gh issue edit <number> --add-label "..."` / `--remove-label "..."`
- **Close**: 先に `gh issue comment <number> --body "..."` で理由を投稿してから `gh issue close <number>` を実行する（既にクローズ済みの Issue に対する `gh issue close --comment` はコメントを落として終了コード 0 を返すため）。

対象リポジトリは `git remote -v` から推定される（clone 内で実行すれば `gh` が自動判定する）。

Issue の起票先は必ず本リポジトリ（`rymetry/veridia`）のみとし、所有していない外部リポジトリ（`mattpocock/skills` 等）には起票しない。fork 環境では上流リポジトリが既定になる場合があるため、セッション初の `gh issue create` 前に `gh repo view --json nameWithOwner` で対象を確認し、意図したリポジトリでなければユーザーへ確認する。

## Pull requests as a triage surface

**PRs as a request surface: no.** _（外部 PR を機能リクエストとして `/triage` の対象に含める場合は `yes` に変更する。）_

`yes` に設定した場合、PR も Issue と同じラベル・状態遷移で扱い、次の `gh pr` コマンドを使用する。

- **Read a PR**: `gh pr view <number>`、続いて `gh pr view <number> --comments`（非 TTY 環境では `--comments` が本文を含めずコメントのみを出力するため）、差分確認は `gh pr diff <number>`。
- **List external PRs for triage**: `gh api --paginate 'repos/{owner}/{repo}/pulls?state=open' --jq '.[] | select(.author_association | IN("OWNER","MEMBER","COLLABORATOR") | not) | {number, title, author: .user.login, author_association, labels: [.labels[].name]}'`。
- **Comment / label / close**: `gh pr comment`、`gh pr edit --add-label`/`--remove-label`、`gh pr close`。

GitHub は Issue と PR で番号空間を共有するため、素の `#42` などはまず `gh pr view 42` で解決し、該当しなければ `gh issue view 42` へフォールバックする。

## When a skill says "publish to the issue tracker"

GitHub Issue を作成する。

## When a skill says "fetch the relevant ticket"

上の **Read an issue** の手順で読み取る。

## Wayfinding operations

`/wayfinder` で使用する。**map** は単一の Issue、各チケットはその **child** Issue として管理する。

- **Map**: `wayfinder:map` ラベルを付与した単一 Issue（本文に Notes / Decisions so far / Fog を保持）。`gh issue create --label wayfinder:map`。
- **Child ticket**: map の GitHub sub-issue として紐づける（上の **Make an issue a sub-issue of a parent** 参照）。sub-issues が使えない場合は map 本文のタスクリストに追加し、子 Issue 先頭に `Part of #<map>` を記載する。ラベルは `wayfinder:<type>`（`research` / `prototype` / `grilling` / `task`）。着手（Claim）時に担当者をアサインする。
- **Blocking**: Conventions の **Blocking** を参照。
- **Frontier query**: map 配下のオープンな sub-issue のうち、担当者なし・未解決ブロッカーなしのものを map 順で取得し、先頭を選ぶ。`gh api --paginate repos/{owner}/{repo}/issues/<map>/sub_issues --jq '.[] | select(.state == "open" and (.assignees | length) == 0 and .issue_dependencies_summary.blocked_by == 0) | "#\(.number) \(.title)"'`。sub-issues なしの場合は map 本文のタスクリストから読み、担当者あり・`Blocked by` に未解決 Issue があるものを除外する。
- **Claim**: セッション最初の書き込みとして `gh issue edit <n> --add-assignee @me` を実行する。
- **Resolve**: `gh issue comment <n> --body "<answer>"` → `gh issue close <n>` を実行し、map の `## Decisions so far` 配下に要約とリンクを追記する。
