import { defineConfig } from 'vitest/config'

// Standalone config: the Svelte plugin is deliberately not loaded so the unit
// tests stay plain TypeScript run in node (no DOM, no component compilation).
export default defineConfig({
  resolve: {
    alias: { $lib: '/src/lib' },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
})
