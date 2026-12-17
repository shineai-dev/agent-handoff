import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const pkgSrc = (name: string) =>
  fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@agent-handoff/core': pkgSrc('core'),
      '@agent-handoff/adapters': pkgSrc('adapters'),
      '@agent-handoff/server': pkgSrc('server'),
      '@agent-handoff/web': pkgSrc('web'),
      '@agent-handoff/cli': pkgSrc('cli'),
    },
  },
  esbuild: {
    jsx: 'automatic',
    jsxImportSource: 'preact',
  },
  test: {
    include: ['packages/*/test/**/*.test.{ts,tsx}'],
  },
});
