import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

export const PINNED_Z3_SOLVER_VERSION = '5.5.0';
export const PINNED_SOLVER_ARCHIVES = [
  {
    name: 'z3-solver',
    version: PINNED_Z3_SOLVER_VERSION,
    url: 'https://registry.npmjs.org/z3-solver/-/z3-solver-5.5.0.tgz',
    integrity: 'sha512-veHTRw8nhnR/oTEUofs1w5/VlKSsyMTI0BVC4afAJPQXPJPTerZrru8uAtOmNRW8snSEdKiTKrAm3qWFhgbEFg==',
  },
  {
    name: 'async-mutex',
    version: '0.3.2',
    url: 'https://registry.npmjs.org/async-mutex/-/async-mutex-0.3.2.tgz',
    integrity: 'sha512-HuTK7E7MT7jZEh1P9GtRW9+aTWiDWWi9InbZ5hjxrnRa39KS4BW04+xLBhYNS2aXhHUIKZSw3gj4Pn1pj+qGAA==',
  },
  {
    name: 'tslib',
    version: '2.9.1',
    url: 'https://registry.npmjs.org/tslib/-/tslib-2.9.1.tgz',
    integrity: 'sha512-a4Ux9VKuIMHsOS7ENbEq6hK2ZGYIT27Rtl0E4eD9KqwxhKiQeMZE/9xb3IdYwWaSOyIBQLExhQgXDTYoiCxnWA==',
  },
] as const;

export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export const PINNED_ARCHIVES_MANIFEST_HASH =
  '74cb195c0791cff4e2876db4b458cf36d06d24940084d4ac983f3cf20c1cd2c7';
export const PINNED_STAGE3_TREE_SHA256 =
  '3a74b3d775da0f598cf4f529da1930a9980b69c85d183a95827d1a9162a3bf5c';
export const GENERATION_PREFIX =
  `v${PINNED_Z3_SOLVER_VERSION}-${PINNED_ARCHIVES_MANIFEST_HASH.slice(0, 12)}-`;

export interface SolverGeneration {
  readonly schemaVersion: 1;
  readonly packageVersion: typeof PINNED_Z3_SOLVER_VERSION;
  readonly manifestSha256: string;
  readonly treeSha256: string;
  readonly z3Version: string;
  readonly files: Readonly<Record<string, string>>;
}

export function treeSha256(files: Readonly<Record<string, string>>): string {
  return sha256(Object.keys(files).sort().map((path) => `${path}\0${files[path]}\n`).join(''));
}

const MAX_UNPACKED = 128 * 1024 * 1024;
const BLOCK = 512;

function octal(field: Buffer): number {
  const text = field.toString('latin1').replace(/[ \0]+$/, '');
  if (!/^[0-7]+$/.test(text)) throw new Error('tar の数値が不正です。');
  return Number.parseInt(text, 8);
}

function headerPath(header: Buffer, directory: boolean) {
  const name = header.toString('latin1', 0, 100).replace(/\0+$/, '');
  const prefix = header.toString('latin1', 345, 500).replace(/\0+$/, '');
  const full = prefix ? `${prefix}/${name}` : name;
  if (!full.startsWith('package/')) throw new Error('tar に package/ 外の項目があります。');
  const path = full.slice('package/'.length);
  if (directory && !path) return;
  const local = directory ? path.replace(/\/$/, '') : path;
  if (local.split('/').some((part) => !/^[\w.-]+$/.test(part) || part === '..' || part === '.')) {
    throw new Error('tar の相対パスが不正です。');
  }
  if (!directory) return local;
}

export function extractPinnedTarball(tar: Buffer): ReadonlyMap<string, Buffer> {
  if (tar.length > MAX_UNPACKED || tar.length % BLOCK) throw new Error('tar の長さが不正です。');
  const files = new Map<string, Buffer>();
  for (let offset = 0; offset < tar.length; offset += BLOCK) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) {
      if (tar.length - offset < 2 * BLOCK || tar.subarray(offset).some((byte) => byte !== 0)) {
        throw new Error('tar の終端が不正です。');
      }
      return files;
    }
    if (header.toString('latin1', 257, 265) !== 'ustar\x0000') {
      throw new Error('ustar 形式が必要です。');
    }
    const checksum = octal(header.subarray(148, 156));
    const normalized = Buffer.from(header).fill(32, 148, 156);
    if (normalized.reduce((sum, byte) => sum + byte, 0) !== checksum) {
      throw new Error('tar のチェックサムが一致しません。');
    }
    const type = header.toString('latin1', 156, 157);
    const size = octal(header.subarray(124, 136));
    const directory = type === '5';
    if (directory ? size !== 0 : type !== '0' && type !== '\0') {
      throw new Error('tar に未対応の項目があります。');
    }
    const path = headerPath(header, directory);
    const start = offset + BLOCK;
    if (start + size > tar.length) throw new Error('tar のデータが不足しています。');
    if (path !== undefined) {
      if (files.has(path)) throw new Error('tar のパスが重複しています。');
      files.set(path, tar.subarray(start, start + size));
    }
    offset += Math.ceil(size / BLOCK) * BLOCK;
  }
  throw new Error('tar の終端がありません。');
}

export function unpackArchive(bytes: Buffer, integrity: string): ReadonlyMap<string, Buffer> {
  if (`sha512-${createHash('sha512').update(bytes).digest('base64')}` !== integrity) {
    throw new Error('配布物の SHA-512 が一致しません。');
  }
  return extractPinnedTarball(gunzipSync(bytes, { maxOutputLength: MAX_UNPACKED }));
}
