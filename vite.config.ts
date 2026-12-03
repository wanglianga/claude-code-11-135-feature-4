/// <reference types="vitest/config" />
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// 教学汇编调试台：Vite + React；测试为纯 VM 核心与控制器逻辑（Node 环境）
export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 5173,
  },
  preview: {
    host: '0.0.0.0',
    port: 4173,
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['./src/test/setup.ts'],
    // 含 12005 步热循环的异步运行与 jsdom 真实 DOM 交互，容器并行负载下放宽单测超时
    testTimeout: 20000,
  },
});
