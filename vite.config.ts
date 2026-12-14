import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { buildSharedWalletFramePolicy } from '@iris/wallet';

const rootDir = fileURLToPath(new URL('.', import.meta.url));

export function sanitizePortableHtml(html: string): string {
  return html
    .replace(/^\s*<link rel="modulepreload".*$/gm, '')
    .replace(/\s+crossorigin(?=[\s>])/g, '');
}

function portableHtmlPlugin(): Plugin {
  return {
    name: 'portable-html',
    apply: 'build',
    transformIndexHtml: { order: 'post', handler: sanitizePortableHtml },
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'iris-frame-policy.json',
        source: `${JSON.stringify(buildSharedWalletFramePolicy(), null, 2)}\n`,
      });
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [portableHtmlPlugin(), svelte()],
  worker: {
    format: 'es',
  },
  build: {
    target: 'es2022',
    rollupOptions: {
      input: {
        index: resolve(rootDir, 'index.html'),
        bridge: resolve(rootDir, 'bridge.html'),
        embed: resolve(rootDir, 'embed.html'),
      },
    },
  },
});
