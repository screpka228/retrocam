import { defineConfig } from 'vite';
import { retrocamAliases } from '../../vite.shared';

export default defineConfig({
  root: __dirname,
  resolve: { alias: retrocamAliases },
  optimizeDeps: {
    // Workspace packages are consumed as TypeScript sources.
    exclude: ['@retrocam/shared', '@retrocam/profile-system', '@retrocam/camera-engine', '@retrocam/video-processing'],
  },
  server: {
    port: 5173,
    host: true,
  },
  build: {
    outDir: 'dist',
    target: 'es2022',
    sourcemap: true,
  },
});
