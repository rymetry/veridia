import { writeFile, WriteStream } from 'node:fs';
import { Duplex, Writable } from 'node:stream';

/**
 * 途中までしか書けなかったことを、失敗として伝える出力先にする。
 * Node の標準出力は、ファイルに向いていると、容量が足りずに途中で切れても成功と知らせる。
 * ファイル以外に向いた標準出力（Duplex）と、fs.createWriteStream の出力先には、この問題がないので、そのまま使う。
 */
export function completeOutput(stream: Writable & { readonly fd?: unknown }): Writable {
  const { fd } = stream;
  if (typeof fd !== 'number' || stream instanceof Duplex || stream instanceof WriteStream) {
    return stream;
  }
  // mutator-disable-next-line ArrowFunction: 書かない誤りは、終わりの知らせも来ないので、時間切れとしてしか現れない。
  return new Writable({ write: (chunk: Buffer, _encoding, done) => writeFile(fd, chunk, done) });
}
