import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { loadEnvFiles } from "./lib/env";
import { parseAllowedOrigins } from "./lib/origin-guard";

/** Repository root: both src/config.ts and dist/server.js sit at depth apps/server/<dir>/. */
export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/**
 * Env files are read from the repository root whatever the working directory is (the dev script runs
 * from apps/server). Real environment variables win, then .env.local, then .env.
 */
export const loadedEnvFiles = loadEnvFiles(repoRoot);

const schema = z.object({
  PORT: z.coerce.number().default(8787),
  HOST: z.string().default("127.0.0.1"),
  DATA_DIR: z.string().default("./data"),
  ANTHROPIC_API_KEY: z.string().optional().default(""),
  ANTHROPIC_MODEL: z.string().default("claude-opus-5-5"),
  TWELVEDATA_API_KEY: z.string().optional().default(""),
  FRED_API_KEY: z.string().optional().default(""),
  CALENDAR_FF_FEED: z
    .string()
    .default("true")
    .transform((v) => v !== "false" && v !== "0"),
  /** Folder for downloaded price-archive files; empty = this computer's per-user cache folder (see defaultArchiveCacheDir). */
  ARCHIVE_CACHE_DIR: z.string().optional().default(""),
  /** Daily history of the dollar index: ECB reference rates (one small request) or the six-pair FX archive (many files). */
  DOLLAR_INDEX_HISTORY: z.enum(["ecb", "archive"]).default("ecb"),
  DEMO_MODE: z.enum(["auto", "force", "off"]).default("auto"),
  ALLOWED_ORIGINS: z.string().optional().default(""),
  LOG_LEVEL: z.string().default("info"),
});

const parsed = schema.parse(process.env);

/**
 * Where downloaded archive files are kept when ARCHIVE_CACHE_DIR is not set: the per-user cache folder
 * of the operating system, outside the project. The files are public price history that never changes,
 * so every copy of the project on this computer shares them, and a fresh clone does not download them
 * again (the archive limits how much one address may download). Null when no home folder is known.
 */
export function defaultArchiveCacheDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = safeHomedir()): string | null {
  const app = "aurum-terminal";
  if (platform === "win32" && env.LOCALAPPDATA) return path.join(env.LOCALAPPDATA, app, "Cache", "dukascopy");
  if (!home) return null;
  if (platform === "darwin") return path.join(home, "Library", "Caches", app, "dukascopy");
  if (platform === "win32") return path.join(home, "AppData", "Local", app, "Cache", "dukascopy");
  return path.join(env.XDG_CACHE_HOME && path.isAbsolute(env.XDG_CACHE_HOME) ? env.XDG_CACHE_HOME : path.join(home, ".cache"), app, "dukascopy");
}

function safeHomedir(): string {
  try {
    return os.homedir();
  } catch {
    return "";
  }
}

const dataDir = path.isAbsolute(parsed.DATA_DIR) ? parsed.DATA_DIR : path.resolve(repoRoot, parsed.DATA_DIR);
/** Where the archive files were kept before they moved out of the project folder; still read, so nothing is downloaded twice. */
const projectArchiveCacheDir = path.join(dataDir, "cache", "dukascopy");
const archiveCacheDir = parsed.ARCHIVE_CACHE_DIR ? (path.isAbsolute(parsed.ARCHIVE_CACHE_DIR) ? parsed.ARCHIVE_CACHE_DIR : path.resolve(repoRoot, parsed.ARCHIVE_CACHE_DIR)) : (defaultArchiveCacheDir() ?? projectArchiveCacheDir);

export const config = {
  ...parsed,
  dataDir,
  archiveCacheDir,
  /** Read-only fallback for files an earlier version stored inside the project (empty when that is the cache folder itself). */
  archiveCacheFallbackDirs: archiveCacheDir === projectArchiveCacheDir ? [] : [projectArchiveCacheDir],
  webDist: path.resolve(repoRoot, "apps/web/dist"),
  hasAnthropic: parsed.ANTHROPIC_API_KEY.length > 0,
  hasTwelveData: parsed.TWELVEDATA_API_KEY.length > 0,
  hasFred: parsed.FRED_API_KEY.length > 0,
  /** Which browser origins and Host names may use the API (localhost always may). */
  originPolicy: parseAllowedOrigins(parsed.ALLOWED_ORIGINS, parsed.HOST),
};

export type AppConfig = typeof config;

/** Feature availability summary exposed to the UI (never includes key values). */
export function featureFlags() {
  return {
    ai: { enabled: config.hasAnthropic, model: config.hasAnthropic ? config.ANTHROPIC_MODEL : null, fallback: "rule-based explainer" },
    goldSpot: { provider: config.hasTwelveData ? "twelvedata+dukascopy+swissquote" : "dukascopy+swissquote", proxy: false },
    /** Spot silver comes from the same providers as spot gold. */
    silverSpot: { provider: config.hasTwelveData ? "twelvedata+dukascopy+swissquote" : "dukascopy+swissquote", proxy: false },
    macro: { yields: config.hasFred ? "fred" : "treasury.gov", dollarIndex: config.DOLLAR_INDEX_HISTORY === "archive" ? "ice-formula-dukascopy+swissquote" : "ice-formula-swissquote+ecb-history" },
    calendar: { officialSchedule: true, forexFactoryFeed: config.CALENDAR_FF_FEED },
    demoMode: config.DEMO_MODE,
  };
}
