import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'prism-pdf-worker',
      enforce: 'pre',
      apply: 'build',
      transform(code, id) {
        // LocalPreview supplies the worker from the patched pdfjs-dist. Do not
        // emit the viewer archive's older fallback worker as an unused asset.
        if (!id.endsWith('/@crackrammer/prism-design-pdf-viewer/dist/index.js')) return;
        const fallback = 'new URL("./pdf.worker.min.mjs", import.meta.url).href';
        if (!code.includes(fallback)) this.error('Review the Prism PDF worker before upgrading');
        return code.replace(fallback, 'undefined');
      },
    },
  ],
  build: {
    outDir: 'dist/studio',
    emptyOutDir: true,
    target: 'esnext',
  },
  server: {
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8765',
        changeOrigin: true,
      },
    },
  },
});
