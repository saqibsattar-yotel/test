import { defineConfig } from "vitest/config";

// The package's own settings, so that running its tests from this folder does not pick up the
// repository-wide project list in ../../vitest.config.ts.
export default defineConfig({ test: { include: ["test/**/*.test.ts"] } });
