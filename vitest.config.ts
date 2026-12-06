import { defineConfig } from 'vitest/config';
import { retrocamAliases } from './vite.shared';

export default defineConfig({
  resolve: { alias: retrocamAliases },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
