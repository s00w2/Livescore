import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 12000,
  },
  optimizeDeps: {
    exclude: ['verovio'],
  },
});
