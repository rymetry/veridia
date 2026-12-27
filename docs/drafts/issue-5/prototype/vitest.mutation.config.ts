import {defineConfig, mergeConfig} from 'vitest/config';
import base from './vitest.config.ts';
// 既定の制限時間が先に切れると、時間切れが Killed に数えられる。
export default mergeConfig(base, defineConfig({test: {testTimeout: 0, hookTimeout: 0}}));
