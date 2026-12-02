import os from "node:os";
import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Tests never read or fill the real per-user archive cache: they get a folder of their own that stays empty.
    env: { ARCHIVE_CACHE_DIR: path.join(os.tmpdir(), "aurum-terminal-tests", "archive-cache") },
  },
});
