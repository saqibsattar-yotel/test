/**
 * A start with a filled cache while the archive refuses the newest file: only an hour of several days is
 * missing. Such a series is served at once, flagged as having gaps, and completed in the background.
 * It is not withheld for minutes the way a series is that is missing a substantial part.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Candle } from "@terminal/core";

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

// Gold: the newest hourly file is refused. Silver: three of its five days are.
const archive = vi.hoisted(() => ({ gold: { missing: 1, missingMs: 3_600_000 }, silver: { missing: 3, missingMs: 3 * 86_400_000 } }));

function series(from: number, to: number, step: number, base: number): Candle[] {
  const out: Candle[] = [];
  for (let t = Math.floor(from / step) * step, i = 0; t < to; t += step, i++) {
    if (new Date(t).getUTCDay() === 6) continue;
    const close = base + Math.sin(i / 7) * (base / 800) + i * (base / 400_000);
    out.push({ time: t, open: close, high: close * 1.0002, low: close * 0.9998, close, volume: 10 });
  }
  return out;
}

vi.mock("../src/providers/dukascopy", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/providers/dukascopy")>();
  const base = (instrument: string) => (instrument === "XAUUSD" ? 4000 : 48);
  const gaps = (instrument: string) => (instrument === "XAUUSD" ? archive.gold : archive.silver);
  return {
    ...real,
    dukascopy: {
      stats: { downloaded: 0, failedAttempts: 0 },
      progress: () => ({ gold: { total: 1, done: 0, failing: archive.gold.missing }, silver: { total: 3, done: 0, failing: archive.silver.missing }, other: { total: 0, done: 0, failing: 0 }, active: 0, queued: 0, state: "ok", resumesAt: null, nextRetryAt: Date.now() + 30_000 }),
      // The completed days behind the previous close are all in the cache; the charts are what has the gaps.
      minuteSeries: async (instrument: string, from: number, now: number, opts: { today?: boolean } = {}) =>
        opts.today === false ? { candles: series(from, Math.floor(now / DAY) * DAY, MIN, base(instrument)), missing: 0, missingMs: 0 } : { candles: series(from, now, MIN, base(instrument)), ...gaps(instrument) },
      // Completed hours only; while a metal's newest files are refused, its hourly history ends two hours earlier.
      hourlySeries: async (instrument: string, months: number, now: number) => ({ candles: series(now - months * 30 * DAY, Math.floor(now / HOUR) * HOUR - (gaps(instrument).missing ? 2 * HOUR : 0), HOUR, base(instrument)), ...gaps(instrument) }),
      dailySeries: async (instrument: string, years: number, now: number) => ({ candles: series(now - years * 365 * DAY, now, DAY, base(instrument)), ...gaps(instrument) }),
      recentDailySeries: async (instrument: string, months: number, now: number) => ({ candles: series(now - months * 30 * DAY, now, DAY, base(instrument)), ...gaps(instrument) }),
    },
  };
});

vi.mock("../src/providers/swissquote", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/providers/swissquote")>();
  return {
    ...real,
    getSwissquoteQuote: async (instrument: string) => (instrument === "XAG/USD" ? { instrument, bid: 48.6, ask: 48.66, mid: 48.63, spread: 0.06, ts: Date.now() } : { instrument, bid: 4010, ask: 4011, mid: 4010.5, spread: 1, ts: Date.now() }),
  };
});

import { isWarming } from "../src/lib/warming";
import { market } from "../src/services/market";
import { MetalSpotProvider, getMetalVerification, getWarmupStatus } from "../src/services/metals";

describe("a start with a filled cache while the archive refuses the newest file", () => {
  const provider = new MetalSpotProvider();
  beforeAll(() => {
    vi.useFakeTimers({ now: Date.UTC(2026, 10, 11, 12, 0, 0), toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    vi.stubGlobal("fetch", async () => {
      throw new Error("no network in this test");
    });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  const settle = async <T>(p: Promise<T>, ms = 2600) => {
    const out = p.then(
      (value) => ({ value, error: null as unknown }),
      (error: unknown) => ({ value: null as T | null, error }),
    );
    await vi.advanceTimersByTimeAsync(ms);
    return out;
  };

  it("serves the chart at once when only the newest hour is missing, and says that it has a gap", async () => {
    const gold = await settle(market.getCandles("XAUUSD", "5m", 500), 300);
    expect(gold.error).toBeNull();
    expect(gold.value?.candles.length).toBe(500);
    expect(gold.value?.source.incomplete).toBe(true);
    expect(gold.value?.source.note).toContain("has gaps");
    expect(gold.value?.warnings.join(" ")).toContain("XAU/USD 5m: part of the price history could not be downloaded yet");
    expect(getWarmupStatus().goldGaps).toBe(true);
  });

  it("does the same for the hourly and daily charts, where an hour is an even smaller part", async () => {
    for (const tf of ["1h", "1d"] as const) {
      const gold = await settle(market.getCandles("XAUUSD", tf, 300), 300);
      expect(gold.error).toBeNull();
      expect(gold.value?.source.incomplete).toBe(true);
    }
  });

  it("gives the price and the change, but no day range from a chart that has a gap", async () => {
    const q = await settle(provider.getQuote("XAUUSD"));
    expect(q.value?.price).toBe(4010.5);
    expect(q.value?.changePct24h).not.toBeNull();
    expect(q.value?.high24h).toBeUndefined();
    expect(q.value?.low24h).toBeUndefined();
  });

  it("shows the archive's hours-old close in the price check, but does not count it against the live quotes", async () => {
    const check = await settle(getMetalVerification("XAUUSD"), 6000);
    expect(check.value?.spot.swissquote?.price).toBe(4010.5);
    expect(check.value?.spot.dukascopyLastClose).toMatchObject({ ts: Date.UTC(2026, 10, 11, 10, 0, 0), compared: false });
    // One live source answered in this test (no network): with the stale close left out there is nothing to compare.
    expect(check.value?.spot.maxDeviationPct).toBeNull();
    expect(check.value?.spot.status).toBe("insufficient");
    expect(check.value?.notes.join(" ")).toContain("last hourly close is from 2026-11-11 10:00 UTC");
    expect(check.value?.notes.join(" ")).toContain("not counted in the spread");
  });

  it("still holds back a chart that is missing most of its days, and does not call that a first download", async () => {
    const silver = await settle(market.getCandles("XAGUSD", "5m", 500));
    expect(isWarming(silver.error)).toBe(true);
    expect((silver.error as Error).message).toContain("Spot-silver price history is still being downloaded: part of it has not arrived yet");
    expect((silver.error as Error).message).not.toContain("first time");
    expect(getWarmupStatus().silverGaps).toBe(false); // nothing of silver is being served with gaps
  });

  it("completes both by itself when the files arrive", async () => {
    archive.gold = { missing: 0, missingMs: 0 };
    archive.silver = { missing: 0, missingMs: 0 };
    await vi.advanceTimersByTimeAsync(61_000); // past the short lifetimes used while gaps exist
    await settle(market.getCandles("XAUUSD", "5m", 500), 600);
    const gold = await settle(market.getCandles("XAUUSD", "5m", 500), 600);
    expect(gold.value?.source.incomplete).toBeUndefined();
    expect(gold.value?.warnings).toEqual([]);
    const silver = await settle(market.getCandles("XAGUSD", "5m", 500), 600);
    expect(silver.error).toBeNull();
    expect(silver.value?.source.incomplete).toBeUndefined();
    expect(getWarmupStatus()).toMatchObject({ goldGaps: false, silverGaps: false });
    const q = await settle(provider.getQuote("XAUUSD"));
    expect(q.value?.high24h).toBeGreaterThanOrEqual(4010.5);
    expect(q.value?.low24h).toBeLessThanOrEqual(4010.5);
    // With the newest hour in, the archive close is an hour old at most and counts again.
    const check = await settle(getMetalVerification("XAUUSD"), 6000);
    expect(check.value?.spot.dukascopyLastClose).toMatchObject({ ts: Date.UTC(2026, 10, 11, 12, 0, 0), compared: true });
    expect(check.value?.spot.status).toBe("verified");
    expect(check.value?.notes.join(" ")).not.toContain("not counted");
  });
});
