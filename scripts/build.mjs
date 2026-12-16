import { build } from 'esbuild';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const distDir = resolve(rootDir, 'dist');

mkdirSync(distDir, { recursive: true });

const common = {
  bundle: true,
  sourcemap: true,
  logLevel: 'info',
};

await Promise.all([
  // 1. Electron Main Process
  build({
    ...common,
    entryPoints: [resolve(rootDir, 'src/main/index.ts')],
    outfile: resolve(distDir, 'main.cjs'),
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron', 'electron-updater', 'koffi'],
  }),

  // 2. Isolated Preload Script
  build({
    ...common,
    entryPoints: [resolve(rootDir, 'src/preload/index.ts')],
    outfile: resolve(distDir, 'preload.cjs'),
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron'],
  }),

  // 3. Renderer Runtime (injected cleanly into web.stremio.com)
  build({
    ...common,
    entryPoints: [resolve(rootDir, 'src/renderer/index.ts')],
    outfile: resolve(distDir, 'renderer.iife.js'),
    platform: 'browser',
    format: 'iife',
    target: 'chrome134',
  }),

  // 4. Local UI Preview Harness (serves dist/renderer.iife.js on PORT for overlay testing)
  build({
    ...common,
    entryPoints: [resolve(rootDir, 'scripts/previewServer.ts')],
    outfile: resolve(distDir, 'web-server.cjs'),
    platform: 'node',
    format: 'cjs',
    target: 'node22',
  }),
]);

const iconSrc = resolve(rootDir, 'assets/icon.png');
if (existsSync(iconSrc)) {
  copyFileSync(iconSrc, resolve(distDir, 'icon.png'));
}

console.log('Built dist/main.cjs, dist/preload.cjs, dist/renderer.iife.js, and dist/web-server.cjs');
