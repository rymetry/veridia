# 案B: 変更の計画を作り、まとめて適用する

共通部分は common.md。試作は prototype-b/。

## 形

```ts
// 書いてよい場所の一覧。qa/ の下と、.gitignore・.gitattributes だけ
type ManagedPath
type Change =
  | {kind: 'directory'; path: ManagedPath}
  | {kind: 'file'; path: ManagedPath; bytes; basedOn: Uint8Array | undefined}   // basedOn: 計画時の内容

interface ArtifactStore {
  read(path): Promise<Uint8Array | undefined>
  list(directory): Promise<ManagedPath[]>       // 一時ファイルは除く。ないディレクトリは空
  apply(changes: readonly Change[]): Promise<void>
}
openArtifactStore(cwd, ops?): Promise<ArtifactStore>

planInitialization(state, projectFile): Change[]   // 入出力をしない純粋な関数
```

## 流れ

1. `init` は3つのファイルを読み、`planInitialization` で変更の一覧を作る。
2. `apply` が次の順で適用する。
   1. すべての変更について、種類の衝突と、`basedOn` が今の内容と同じことを確かめる。
   2. ディレクトリを作る。
   3. **すべての一時ファイルを書き終える。**容量不足や権限の誤りはここで出て、既存のファイルは1つも変わらない。
   4. もう一度 `basedOn` を確かめる。
   5. 一覧の順にリネームする。`project.yaml` が最後。
3. 失敗したら一時ファイルをすべて消す。リネームの途中で失敗したときは、置き換え済みのファイルを `details.applied` で返す。再実行すると残りだけが計画になる。

## 持ち主

- 書き込みの手段は `apply` 1つだけ。個別の書き込みは公開しない。
- 何を書くかは純粋な関数が決め、どう書くかは `apply` が決める。

## 後続のチケットでの使われ方

- #6 `check` は `list` と `read` だけを使う。
- #9 `decide` は、判断の根拠にした内容を `basedOn` に渡せば、判断した後の変更を検出できる。
- #17 `emit` は生成物の一覧を1回の `apply` で書く。

## 得るものと失うもの

- 得る: 失敗の大半が、既存ファイルに触る前に出る。同時変更の検出が全コマンドで同じになる。変更内容の判断を、ファイルなしでテストできる。
- 失う: `init` だけを見れば仕組みが1段多い。`basedOn` の確認とリネームの間の短い隙間は残る。
