import { defineConfig } from 'vitest/config';

// Runs a review against a real OpenCode server. Kept out of `npm test`: it
// needs the sandbox image (SMOKE_IMAGE) or an `opencode` binary on the PATH.
export default defineConfig({
  test: {
    include: ['smoke/**/*.smoke.ts'],
    environment: 'node',
    testTimeout: 120_000,
    hookTimeout: 240_000,
  },
});
