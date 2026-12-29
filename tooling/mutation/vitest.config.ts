import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import base from '../../vitest.config.ts';

export default defineConfig({
  root: fileURLToPath(new URL('../../', import.meta.url)),
  test: {
    ...base.test,
    include: ['packages/*/test/**/*.test.ts'],
    setupFiles: [
      './tooling/isolate-working-directory.ts',
      './tooling/mutation/record-kill-reasons.ts',
    ],
    // 既定の制限時間が先に切れると、時間切れが Killed に数えられる。
    testTimeout: 0,
    hookTimeout: 0,
  },
});
