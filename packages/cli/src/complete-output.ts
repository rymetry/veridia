import { writeFile } from 'node:fs';
import { Duplex, Writable } from 'node:stream';

/** Node は、プロセスの標準出力と標準エラーに、番号と、この目印を付ける。 */
type StandardOutput = { readonly fd?: number; readonly _isStdio?: boolean };

/**
 * 途中までしか書けなかったことを、失敗として伝える出力先にする。
 * Node の標準出力は、ファイルに向いていると、容量が足りずに途中で切れても成功と知らせる。
 * ファイル以外に向いた標準出力（Duplex）には、この問題がない。呼び出し側が用意した出力先や、write を差し替えた標準出力は、その処理を飛ばさないよう、そのまま使う。
 */
export function completeOutput(stream: Writable & StandardOutput): Writable {
  const { _isStdio: isStandard, write } = stream;
  const isFile = isStandard && write === Writable.prototype.write && !(stream instanceof Duplex);
  // 呼び出し側が用意した出力先の fd は、読むだけで例外になることもある。
  const fd = isFile ? stream.fd : undefined;
  if (fd === undefined) return stream;
  // mutator-disable-next-line ArrowFunction: 書かない誤りは、終わりの知らせも来ないので、時間切れとしてしか現れない。
  return new Writable({ write: (chunk: Buffer, _encoding, done) => writeFile(fd, chunk, done) });
}
