import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
// 変異したコードが壊れたパスへ書いても、リポジトリを汚さない。
process.chdir(mkdtempSync(join(tmpdir(), 'packages-test-')));
