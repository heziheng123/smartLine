import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tsconfigPaths from "vite-tsconfig-paths";
import viteCompression from 'vite-plugin-compression';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const excalidrawFonts = new URL('./node_modules/@excalidraw/excalidraw/dist/prod/fonts/', import.meta.url);

// Playwright（`npm run test:e2e`）通过 `npm run dev:e2e`（--mode e2e）或 SMARTLINE_E2E=1
// 启动专用开发服务器：关闭 HMR 与文件监听，彻底杜绝测试产物、并发编辑等任何
// 文件变化把正在运行的用例整页刷新（表现为 Execution context was destroyed、
// 右键菜单消失等随机失败）。
// 必须同时支持 --mode：Playwright webServer 的 env 在部分平台不一定传递成功。
// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const e2eMode = mode === 'e2e' || process.env.SMARTLINE_E2E === '1';
  if (e2eMode) console.log('[smartline] E2E dev server: HMR and file watching disabled');
  return {
  resolve: {
    dedupe: ['react', 'react-dom']
  },
  optimizeDeps: {
    // 扫描全部源码（含 src/testing）：把所有依赖在启动时一次性预构建完成，
    // 避免长跑 E2E 中途动态 import 触发 Vite 重新优化并让所有页面整页重载。
    entries: ['index.html', 'src/**/*.{ts,tsx}'],
    include: ['ical.js']
  },
  server: {
    // E2E 模式下关闭 HMR 与监听：测试运行期间不再有任何整页刷新。
    hmr: !e2eMode,
    watch: e2eMode ? null : {
      // Playwright 的 trace/视频产物写在项目根目录内，Vite 监听会反复触发整页刷新，
      // 既拖慢测试启动也会打断正在运行的用例。
      ignored: [
        '**/test-results/**',
        '**/test-results-*/**',
        '**/playwright-report/**',
        '**/dist/**',
        '**/dist-*/**',
        '**/.dbg/**',
      ],
    },
    // 开发服务器启动后立即预转换主入口及其依赖，避免首次打开页面时等待逐模块编译。
    warmup: {
      clientFiles: ['./src/main.tsx'],
    },
  },
  build: {
    sourcemap: process.env.UPLOAD_PRIVATE_SOURCEMAPS === 'true' ? 'hidden' : false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/');
          if (
            normalized.includes('/node_modules/react/')
            || normalized.includes('/node_modules/react-dom/')
            || normalized.includes('/node_modules/scheduler/')
          ) return 'vendor-react';
          if (
            normalized.includes('/node_modules/framer-motion/')
            || normalized.includes('/node_modules/motion-dom/')
            || normalized.includes('/node_modules/motion-utils/')
          ) return 'vendor-motion';
          if (normalized.includes('/node_modules/zustand/')) return 'vendor-state';
          if (normalized.includes('/node_modules/@liveblocks/') && !normalized.includes('/@liveblocks/yjs/')) return 'vendor-liveblocks';
          if (normalized.includes('/node_modules/d3-')) return 'vendor-d3';
          if (normalized.includes('/node_modules/dayjs/')) return 'vendor-date';
          if (normalized.includes('/node_modules/dompurify/')) return 'vendor-sanitize';
          if (normalized.includes('/node_modules/localforage/')) return 'vendor-storage';
          if (normalized.includes('/node_modules/katex/') || normalized.includes('/node_modules/marked/')) return 'vendor-rich-text';
          if (normalized.includes('/node_modules/lucide-react/')) return 'vendor-icons';
        }
      }
    }
  },
  plugins: [
    react(),
    tsconfigPaths(),
    {
      name: 'smartline-excalidraw-fonts',
      apply: 'build',
      generateBundle() {
        for (const entry of readdirSync(excalidrawFonts, { recursive: true, withFileTypes: true })) {
          if (!entry.isFile()) continue;
          const path = fileURLToPath(excalidrawFonts);
          const directory = entry.parentPath.slice(path.length).replaceAll('\\', '/');
          this.emitFile({
            type: 'asset',
            fileName: ['excalidraw-assets/fonts', directory, entry.name].filter(Boolean).join('/'),
            source: readFileSync(new URL([directory, entry.name].filter(Boolean).join('/'), excalidrawFonts)),
          });
        }
      },
    },
    viteCompression({
      algorithm: 'gzip',
      ext: '.gz',
    }),
    viteCompression({
      algorithm: 'brotliCompress',
      ext: '.br',
    })
  ],
  };
})
