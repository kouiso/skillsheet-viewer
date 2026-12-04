import { defineConfig, mergeConfig } from 'vitest/config';

import { sharedVitestConfig } from './vitest.shared';

export default mergeConfig(
  sharedVitestConfig,
  defineConfig({
    test: {
      environment: 'jsdom',
      setupFiles: './src/test/setup.ts',
      css: true,
      // PDF の実バイト描画は vitest.config.pdf.ts、DB 層と CLI スクリプトと
      // `*.node.test.ts`（MCP ルート等のサーバー経路）は vitest.config.node.ts が、
      // それぞれ node 環境で受け持つ。
      exclude: [
        'e2e/**',
        '**/node_modules/**',
        '**/dist/**',
        '**/*.node.test.tsx',
        '**/*.node.test.ts',
        'src/db/**',
        'script/**',
        // python を子プロセスで呼ぶ GitHub Actions 側の試験は node 設定で回す。
        '.github/scripts/**',
      ],
    },
  }),
);
