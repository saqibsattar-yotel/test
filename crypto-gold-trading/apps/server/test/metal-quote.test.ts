/**
 * The gold and silver quote: live price, change against the previous UTC daily close, and the day's range.
 * The previous close comes from completed days only (a few files that never change), so it never waits
 * for today's newest archive files; the day's range is added from the intraday series when that is loaded.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Candle } from "@terminal/core";

const archive = vi.hoisted(() => ({ recentDayRequests: [] as { instrument: string; today: boolean | undefined }[], yesterdayRefused: false }));

const MIN = 60_000;
const DAY = 86_400_000;
/** A price that rises through each day and steps up one dollar per day: every day's close, high and low are known. */
const priceAt = (t: number, base: number) => base + (Math.floor(t / DAY) % 50) + ((t % DAY) / DAY) * 10;
const dayLow = (dayStart: number, base: number) => priceAt(dayStart, base);
const dayClose = (dayStart: number, base: number) => priceAt(dayStart + DAY - MIN, base);

function minutes(from: number, to: number, base: number): Candle[] {
  const out: Candle[] = [];
  for (let t = Math.floor(from / DAY) * DAY; t < to; t += MIN) {
    const dow = new Date(t).getUTCDay();
    if (dow === 6 || dow === 0) continue; // no weekend files in this stand-in archive
    const p = priceAt(t, base);
    out.push({ time: t, open: p, high: p, low: p, close: p, volume: 1 });
  }
  return out;
}

vi.mock("../src/providers/dukascopy", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/providers/dukascopy")>();
  const base = (instrument: string) => (instrument === "XAUUSD" ? 4000 : 40);
  return {
    ...real,
    dukascopy: {
      stats: { downloaded: 0, failedAttempts: 0 },
      progress: () => ({ gold: { total: 0, done: 0, failing: 0 }, silver: { total: 0, done: 0, failing: 0 }, other: { total: 0, done: 0, failing: 0 }, active: 0, queued: 0, state: "ok", resumesAt: null, nextRetryAt: null }),
      minuteSeries: async (instrument: string, from: number, now: number, opts: { today?: boolean } = {}) => {
        if (now - from <= 3 * DAY) archive.recentDayRequests.push({ instrument, today: opts.today });
        const end = opts.today === false ? Math.floor(now / DAY) * DAY : Math.floor(now / 3_600_000) * 3_600_000;
        const candles = minutes(from, end, base(instrument));
        const yesterday = Math.floor(now / DAY) * DAY - DAY;
        if (opts.today === false && archive.yesterdayRefused) return { candles: candles.filter((c) => c.time < yesterday), missing: 1, missingMs: DAY };
        return { candles, missing: 0, missingMs: 0 };
      },
      hourlySeries: async () => ({ candles: [], missing: 0 }),
      dailySeries: async () => ({ candles: [], missing: 0 }),
      recentDailySeries: async () => ({ candles: [], missing: 0 }),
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

import { MetalSpotProvider, getInstrumentCandles } from "../src/services/metals";

const WEDNESDAY_NOON = Date.UTC(2026, 10, 11, 12, 0, 0);
const TUESDAY = Date.UTC(2026, 10, 10);
const WEDNESDAY = Date.UTC(2026, 10, 11);

describe("gold and silver quote", () => {
  const provider = new MetalSpotProvider();
  beforeAll(() => vi.useFakeTimers({ now: WEDNESDAY_NOON, toFake: ["Date"] }));
  afterAll(() => vi.useRealTimers());

  it("measures the change against yesterday's close, which it takes from completed days only", async () => {
    const q = await provider.getQuote("XAUUSD");
    expect(q.price).toBe(4010.5);
    expect(archive.recentDayRequests).toEqual([{ instrument: "XAUUSD", today: false }]); // today's files are not waited for
    const previousClose = dayClose(TUESDAY, 4000);
    expect(q.change24h).toBeCloseTo(4010.5 - previousClose, 6);
    expect(q.changePct24h).toBeCloseTo(((4010.5 - previousClose) / previousClose) * 100, 6);
    expect(q.source.note).toContain("previous UTC daily close");
  });

  it("claims no day range while the intraday history is not loaded: a few live samples are not the day", async () => {
    const q = await provider.getQuote("XAUUSD");
    expect(q.changePct24h).not.toBeNull();
    expect(q.high24h).toBeUndefined();
    expect(q.low24h).toBeUndefined();
  });

  it("adds the day's range from the intraday series once that is loaded", async () => {
    await getInstrumentCandles("XAUUSD", "5m", 500, Infinity);
    const q = await provider.getQuote("XAUUSD");
    // The high is the archive's last completed minute before noon; the low is the live price, which in this
    // stand-in data sits below everything the day has traded (the range always includes the current price).
    expect(q.high24h).toBeCloseTo(priceAt(WEDNESDAY_NOON - MIN, 4000), 6);
    expect(q.high24h).toBeGreaterThan(4010.5);
    expect(q.low24h).toBeCloseTo(Math.min(dayLow(WEDNESDAY, 4000), 4010.5), 6);
  });

  it("treats silver the same way, on its own files", async () => {
    const q = await provider.getQuote("XAGUSD");
    expect(q.price).toBe(48.63);
    expect(q.change24h).toBeCloseTo(48.63 - dayClose(TUESDAY, 40), 6);
    expect(archive.recentDayRequests.filter((r) => r.instrument === "XAGUSD")).toEqual([{ instrument: "XAGUSD", today: false }]);
  });

  it("shows Friday's change and Friday's range over the weekend", async () => {
    vi.setSystemTime(Date.UTC(2026, 10, 14, 10, 0, 0)); // Saturday: the market is closed
    const friday = Date.UTC(2026, 10, 13);
    const thursday = Date.UTC(2026, 10, 12);
    const q = await provider.getQuote("XAUUSD");
    expect(q.source.quality).toBe("closed");
    expect(q.change24h).toBeCloseTo(4010.5 - dayClose(thursday, 4000), 6);
    expect(q.low24h).toBeCloseTo(Math.min(dayLow(friday, 4000), 4010.5), 6);
    expect(q.high24h).toBeCloseTo(Math.max(dayClose(friday, 4000), 4010.5), 6);
  });

  it("shows no change, rather than one against an older close, while yesterday's file is refused", async () => {
    vi.setSystemTime(Date.UTC(2026, 10, 18, 12, 0, 0)); // the next Wednesday: the recent days are loaded afresh
    archive.yesterdayRefused = true; // Monday's file is there, Tuesday's is not
    const q = await provider.getQuote("XAUUSD");
    expect(q.price).toBe(4010.5);
    expect(q.change24h).toBeNull();
    expect(q.changePct24h).toBeNull();
    expect(q.high24h).toBeUndefined();
    expect(q.source.note).toContain("previous close is still being downloaded");

    archive.yesterdayRefused = false; // the file arrives
    vi.setSystemTime(Date.UTC(2026, 10, 18, 12, 1, 0));
    await provider.getQuote("XAUUSD");
    const after = await provider.getQuote("XAUUSD");
    expect(after.change24h).toBeCloseTo(4010.5 - dayClose(Date.UTC(2026, 10, 17), 4000), 6);
  });
});
