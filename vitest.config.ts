import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    setupFiles: "./packages/client/src/test/setup.ts",
    include: ["packages/client/src/**/*.test.{ts,tsx}"],
    exclude: ["**/node_modules/**", "**/dist/**", "**/tests/e2e/**", ".claude/**"],
    // Some tests draw the whole workspace: seconds on a busy machine, and no test measures them.
    testTimeout: 20_000,
    hookTimeout: 30_000,
    css: {
      include: [/WorkspaceToolbar\.css/],
    },
  },
});
