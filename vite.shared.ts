import { fileURLToPath } from 'node:url';
import type { AliasOptions } from 'vite';

const p = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));

const pkg = (name: string) => [
  { find: `^@retrocam/${name}$`, replacement: p(`./packages/${name}/src/index.ts`) },
  { find: `^@retrocam/${name}/(.*)$`, replacement: p(`./packages/${name}/src/$1`) },
];

/**
 * Single source of truth for package aliases, shared between the app
 * build config (apps/converter/vite.config.ts) and tests (vitest.config.ts).
 */
export const retrocamAliases: AliasOptions = [
  ...pkg('shared'),
  ...pkg('profile-system'),
  ...pkg('camera-engine'),
  ...pkg('video-processing'),
];
