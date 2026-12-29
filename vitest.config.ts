import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'tooling/test/**/*.test.ts'],
    setupFiles: ['./tooling/isolate-working-directory.ts'],
    pool: 'forks',
    // Windows では Git やビルド済み CLI の起動と、作ったファイルの削除が遅く、既定の時間では足りないことがある。
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
