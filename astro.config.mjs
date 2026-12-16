// @ts-check
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';

// Static site that runs only on your machine: `pnpm dev` or `pnpm build && pnpm preview`.
export default defineConfig({
  output: 'static',
  devToolbar: { enabled: false },
  i18n: {
    locales: ['es', 'en'],
    defaultLocale: 'es',
    routing: { prefixDefaultLocale: false }
  },
  vite: {
    plugins: [tailwindcss()],
    optimizeDeps: {
      // Pre-bundled at startup: discovering them later (in a worker or a lazy
      // import) makes Vite reload the page in the middle of a transcription.
      include: ['@huggingface/transformers', 'docx'],
      exclude: ['mediabunny']
    },
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url))
      }
    },
    worker: {
      format: 'es'
    }
  }
});
