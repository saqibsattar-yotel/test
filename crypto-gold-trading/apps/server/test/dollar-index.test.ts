/**
 * The dollar index by default: the live value from bank FX quotes, the daily history from the ECB's
 * reference rates (one small request). The FX archive is not touched at all, which keeps a first start
 * dozens to hundreds of archive downloads lighter. (The archive-built history is covered by the
 * first-start and archive-gaps tests, which switch DOLLAR_INDEX_HISTORY to "archive".)
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Candle } from "@terminal/core";

const state = vi.hoisted(() => ({ live: 102.3, fxArchiveRequests: [] as string[], ecbRequests: 0, ecbDown: false }));

const HOUR = 3_600_000;
const DAY = 86_400_000;
function series(from: number, to: number, step: number, base: number): Candle[] {
  const out: Candle[] = [];
  for (let t = Math.floor(from / step) * step, i = 0; t < to; t += step, i++) {
    if (new Date(t).getUTCDay() === 6) continue;
    const close = base + Math.sin(i / 7) * (base / 800);
    out.push({ time: t, open: close, high: close * 1.0003, low: close * 0.9997, close, volume: 10 });
  }
  return out;
}

vi.mock("../src/providers/dukascopy", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/providers/dukascopy")>();
  const base = (instrument: string) => (instrument === "XAUUSD" ? 4000 : 48);
  const build = async (instrument: string, candles: () => Candle[]) => {
    if (instrument !== "XAUUSD" && instrument !== "XAGUSD") state.fxArchiveRequests.push(instrument);
    return { candles: candles(), missing: 0 };
  };
  return {
    ...real,
    dukascopy: {
      stats: { downloaded: 0, failedAttempts: 0 },
      progress: () => ({ gold: { total: 0, done: 0, failing: 0 }, silver: { total: 0, done: 0, failing: 0 }, other: { total: 0, done: 0, failing: 0 }, active: 0, queued: 0, state: "ok", resumesAt: null, nextRetryAt: null }),
      minuteSeries: (instrument: string, from: number, now: number) => build(instrument, () => series(from, now, 60_000, base(instrument))),
      hourlySeries: (instrument: string, months: number, now: number) => build(instrument, () => series(now - months * 30 * DAY, now, HOUR, base(instrument))),
      dailySeries: (instrument: string, years: number, now: number) => build(instrument, () => series(now - years * 365 * DAY, now, DAY, base(instrument))),
      recentDailySeries: (instrument: string, months: number, now: number) => build(instrument, () => series(now - months * 30 * DAY, now, DAY, base(instrument))),
    },
  };
});

vi.mock("../src/providers/swissquote", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/providers/swissquote")>();
  return {
    ...real,
    getSwissquoteQuote: async (instrument: string) => (instrument === "XAG/USD" ? { instrument, bid: 48.6, ask: 48.66, mid: 48.63, spread: 0.06, ts: Date.now() } : { instrument, bid: 4010, ask: 4011, mid: 4010.5, spread: 1, ts: Date.now() }),
    getLiveDxyFromSwissquote: async () => ({ value: state.live, ts: Date.now(), components: { EURUSD: 1.1, USDJPY: 150, GBPUSD: 1.3, USDCAD: 1.4, USDSEK: 9.5, USDCHF: 0.82 } }),
  };
});

import { cache } from "../src/lib/cache";
import { syntheticDxy } from "../src/providers/macro";
import { market } from "../src/services/market";
import { getDxy, getMetalVerification, getWarmupStatus, prewarm } from "../src/services/metals";
import { featureFlags } from "../src/config";

const RATES = { EUR: 0.9, JPY: 150, GBP: 0.77, CAD: 1.4, SEK: 9.5, CHF: 0.82 };
const ECB_LEVEL = syntheticDxy(RATES);

/** A year of ECB reference rates, business days only, the way the Frankfurter API returns them. */
function ecbRates(): string {
  const rates: Record<string, typeof RATES> = {};
  for (let t = Date.now() - 400 * DAY; t <= Date.now(); t += DAY) {
    const d = new Date(t);
    if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;
    rates[d.toISOString().slice(0, 10)] = RATES;
  }
  return JSON.stringify({ base: "USD", rates });
}

describe("dollar index with the default history source (ECB reference rates)", () => {
  beforeAll(() => {
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("frankfurter")) {
        state.ecbRequests++;
        return state.ecbDown ? new Response("not found", { status: 404 }) : new Response(ecbRates(), { status: 200 });
      }
      return new Response("not found", { status: 404 }); // every other source is out in this test
    });
  });
  afterAll(() => vi.unstubAllGlobals());

  it("says in the feature summary where the dollar index comes from", () => {
    expect(featureFlags().macro.dollarIndex).toBe("ice-formula-swissquote+ecb-history");
  });

  it("serves the live value at once and the ECB series as its daily history, without waiting for any download", async () => {
    state.live = ECB_LEVEL * 1.002;
    const dxy = await getDxy();
    expect(dxy.value).toBe(state.live);
    expect(dxy.quality === "live" || dxy.quality === "closed").toBe(true);
    expect(dxy.historySource).toBe("ecb");
    expect(dxy.historyWarming).toBe(false);
    expect(dxy.history1d.length).toBeGreaterThan(250);
    expect(dxy.history1d[dxy.history1d.length - 1].value).toBeCloseTo(ECB_LEVEL, 6);
    expect(dxy.archiveLastClose).toBeNull();
    expect(dxy.computedVsArchivePct).toBeNull();
    expect(dxy.source.label).not.toContain("Dukascopy");
    expect(dxy.source.note).toContain("ECB");
  });

  it("labels the macro series as the reference-rate series it is, and never calls it warming", async () => {
    const macro = await market.getMacro();
    expect(macro.dxyWarming).toBe(false);
    expect(macro.dxy?.id).toBe("DXY_SYNTH");
    expect(macro.dxy?.source.quality).toBe("proxy");
    expect(macro.dxy?.latest).toBeCloseTo(ECB_LEVEL, 6);
  });

  it("checks the live value against the latest ECB fixing, with room for a day's move", async () => {
    const close = await getMetalVerification("XAUUSD");
    expect(close.dxy.comparedWith).toBe("ecb");
    expect(close.dxy.tolerancePct).toBe(1);
    expect(close.dxy.archiveLastClose).toBeNull();
    expect(close.dxy.maxDeviationPct).toBeCloseTo(0.2, 1);
    expect(close.dxy.status).toBe("verified");
    expect(close.warming).toBe(false);
    expect(close.notes.join(" ")).toContain("ECB reference rates");

    // A live value far from the fixing (a wrong rate or a broken formula) is reported, not waved through.
    state.live = ECB_LEVEL * 1.05;
    cache.delete("silver:verification");
    const far = await getMetalVerification("XAGUSD");
    expect(far.dxy.status).toBe("divergent");
    state.live = ECB_LEVEL * 1.002;
  });

  it("asked the ECB source once for all of that, and the FX archive not at all", async () => {
    await prewarm();
    expect(getWarmupStatus().dollarIndex).toBe("ready");
    expect(state.ecbRequests).toBe(1);
    expect(state.fxArchiveRequests).toEqual([]);
  });

  it("keeps the live value when the ECB source is down, and leaves that source alone for a minute", async () => {
    cache.delete("dxy:synthetic");
    state.ecbDown = true;
    state.ecbRequests = 0;
    const first = await getDxy();
    expect(first.value).toBe(state.live);
    expect(first.history1d).toEqual([]);
    expect(first.historyWarming).toBe(false);
    await getDxy();
    await getDxy();
    expect(state.ecbRequests).toBe(1);
  });
});
