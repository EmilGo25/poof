import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Many tests here run real git and node processes, about 5 times slower on CI than on a laptop.
  test: { testTimeout: 30_000 },
});
