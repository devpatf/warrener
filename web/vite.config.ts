import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const target = env.VITE_API_TARGET || 'http://127.0.0.1:3300';
  const proxy = Object.fromEntries(
    ['/api', '/oauth', '/.well-known', '/downloads', '/install.sh'].map((p) => [p, { target, changeOrigin: false }]),
  );
  return {
    plugins: [react()],
    server: { port: 5180, strictPort: true, proxy },
    preview: { port: 5180, proxy },
    build: { outDir: 'dist', sourcemap: false, chunkSizeWarningLimit: 900 },
  };
});
