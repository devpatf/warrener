import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// VITE_MOCK=1 swaps the Wails bindings for an in-browser mock (see src/bridge/mock.ts),
// so the UI can be developed and screenshotted in a plain browser.
export default defineConfig({
  plugins: [react()],
  server: { host: '127.0.0.1', port: Number(process.env.PORT) || 5190, strictPort: true },
  build: { target: 'es2022', outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 600 },
});
