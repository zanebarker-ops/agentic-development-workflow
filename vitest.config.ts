import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // App tests only; .agents/scripts/*.test.mjs run under node:test
    // via `npm run test:agents`.
    include: ["test/**/*.test.ts"],
  },
});
