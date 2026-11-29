import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  resolve: {
    alias: {
      '@oh-my-pi/pi-tui/text/width': fileURLToPath(new URL('./tests/stubs/omp-tui-width.ts', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
  },
});
