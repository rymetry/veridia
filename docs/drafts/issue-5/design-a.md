# 案A: 小さな部品を順に呼ぶ

共通部分は common.md。試作は prototype-a/。

## 形

```ts
// ワークスペースの根を一度だけ解決し、1ファイルずつ安全に読み書きする
class WorkspaceFiles {
  static open(cwd, ops?): Promise<WorkspaceFiles>
  read(path): Promise<Uint8Array | undefined>
  list(directory): Promise<string[]>            // 一時ファイルは除く。ないディレクトリは空
  ensureDirectory(path): Promise<boolean>
  replace(path, bytes): Promise<void>           // 一時ファイル → リネーム
}
// Tier 1 / Tier 2 の読み書き口。qa/ の外は型で表せない
interface ArtifactStore { read(path: ArtifactPath); list(directory: ArtifactPath); write(path: ArtifactPath, bytes) }

initializeWorkspace(files: WorkspaceFiles, projectFile): Promise<{entries: {path, status: 'created'|'updated'|'unchanged'}[]}>
```

## 流れ

1. 対象をすべて読み、種類の衝突（リンク、ファイルとディレクトリの取り違え）を見つける。ここまで何も書かない。
2. ディレクトリを作る。
3. `.gitattributes`、`.gitignore`、`qa/project.yaml` の順に1つずつ `replace` する。`project.yaml` を最後にするので、これがあれば初期化は終わっている。

途中で失敗したら、そこまでの結果は残る。どれも正しい内容で、再実行すると続きから完了する。

## 持ち主

- 書き込みの安全性は `WorkspaceFiles.replace` だけが持つ。
- Tier 1 / Tier 2 の場所は `ArtifactPath` だけが知る。Git 設定は成果物ではないので `ArtifactStore` を通さず、`WorkspaceFiles` を直接使う。

## 後続のチケットでの使われ方

- #6 `check` は `list` と `read` だけを使う。
- #9 `decide` は「読んだときから変わっていないこと」を確かめてから書く必要がある。この案では、呼び出し側が書く直前に読み直して比べる。
- #17 `emit` は生成物を1つずつ `write` する。

## 得るものと失うもの

- 得る: 部品が小さく、読む順と動く順が同じ。
- 失う: 複数ファイルの2つ目以降で容量不足などが起きると、先の変更だけが残る。同時変更の検出は、必要なコマンドがそれぞれ書く。
