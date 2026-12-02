import { defineConfig } from "vitest/config";

// One test run for the whole repository: each folder below is a project with its own settings
// (apps/server/vitest.config.ts, apps/web/vite.config.ts).
export default defineConfig({
  test: { projects: ["packages/core", "apps/server", "apps/web"] },
});
