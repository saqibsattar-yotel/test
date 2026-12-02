/**
 * US Treasury yields are read from the yearly CSV files the Treasury publishes (the XML feeds this used
 * to read were retired with the Treasury's website move and now answer 404).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { getRealYields, getTreasuryYields, parseTreasuryCsv } from "../src/providers/macro";

// The first lines of the real 2026 files, as published on 2 December 2026.
const NOMINAL_2026 = [
  'Date,"1 Mo","1.5 Month","2 Mo","3 Mo","4 Mo","6 Mo","1 Yr","2 Yr","3 Yr","5 Yr","7 Yr","10 Yr","20 Yr","30 Yr"',
  "12/01/2026,4.30,4.32,4.30,4.32,4.41,4.52,4.69,4.84,4.85,4.89,4.96,5.06,5.46,5.41",
  "11/30/2026,4.29,4.31,4.31,4.33,4.40,4.51,4.67,4.80,4.82,4.86,4.93,5.03,5.44,5.39",
  "11/27/2026,4.31,,4.32,4.34,4.41,4.50,4.66,4.78,4.80,4.84,4.91,5.01,5.42,5.38",
].join("\n");
const REAL_2026 = ['Date,"5 YR","7 YR","10 YR","20 YR","30 YR"', "12/01/2026,2.69,2.77,2.88,3.12,3.25", "11/30/2026,2.66,2.74,2.85,3.10,3.23"].join("\r\n");

/** A year's worth of business-day rows, newest first like the published files. */
function yearFile(year: number, days: number, tenYear: number): string {
  const rows: string[] = [];
  for (let t = Date.UTC(year, 11, 31); rows.length < days && new Date(t).getUTCFullYear() === year; t -= 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;
    const date = `${String(d.getUTCMonth() + 1).padStart(2, "0")}/${String(d.getUTCDate()).padStart(2, "0")}/${year}`;
    rows.push(`${date},4.0,4.0,4.0,4.0,4.0,4.0,4.0,${(tenYear - 0.5).toFixed(2)},4.0,4.0,4.0,${tenYear.toFixed(2)},4.0,4.0`);
  }
  return ['Date,"1 Mo","1.5 Month","2 Mo","3 Mo","4 Mo","6 Mo","1 Yr","2 Yr","3 Yr","5 Yr","7 Yr","10 Yr","20 Yr","30 Yr"', ...rows].join("\n");
}

function stubFiles(files: Record<string, string>): string[] {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(url);
    const name = Object.keys(files).find((k) => url.endsWith(k));
    return name ? new Response(files[name], { status: 200 }) : new Response("<html>Page not found</html>", { status: 404 });
  });
  return asked;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Treasury yearly rate files", () => {
  it("reads the published layout: quoted headers, US dates, newest row first", () => {
    const rows = parseTreasuryCsv(NOMINAL_2026);
    expect(Object.keys(rows).sort()).toEqual(["2026-11-27", "2026-11-30", "2026-12-01"]);
    expect(rows["2026-12-01"]["10 YR"]).toBe(5.06);
    expect(rows["2026-12-01"]["2 YR"]).toBe(4.84);
    expect(rows["2026-12-01"]["1.5 MONTH"]).toBe(4.32);
  });

  it("leaves out a cell the Treasury left empty instead of reading it as zero", () => {
    const rows = parseTreasuryCsv(NOMINAL_2026);
    expect("1.5 MONTH" in rows["2026-11-27"]).toBe(false);
    expect(rows["2026-11-27"]["10 YR"]).toBe(5.01);
  });

  it("reads the real-yield file, whose headers are already upper case and whose lines end in CRLF", () => {
    const rows = parseTreasuryCsv(REAL_2026);
    expect(rows["2026-12-01"]["10 YR"]).toBe(2.88);
    expect(rows["2026-11-30"]["30 YR"]).toBe(3.23);
  });

  it("finds no rows in something that is not a rate file", () => {
    expect(parseTreasuryCsv("<!DOCTYPE html><html><body>Page not found</body></html>")).toEqual({});
    expect(parseTreasuryCsv("")).toEqual({});
  });
});

describe("Treasury yields", () => {
  it("builds the 10-year, 2-year and curve series from the current year's file alone once it is long enough", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 12), toFake: ["Date"] });
    const asked = stubFiles({ "par-yield-curve-rates-2026.csv": yearFile(2026, 229, 5.06) });
    const { dgs10, dgs2, curve2s10s } = await getTreasuryYields();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("/daily-treasury-rate-archives/par-yield-curve-rates-2026.csv");
    expect(dgs10.points).toHaveLength(229);
    expect(dgs10.points[0].date < dgs10.points[228].date).toBe(true); // oldest first
    expect(dgs10.latest).toBe(5.06);
    expect(dgs2.latest).toBe(4.56);
    expect(curve2s10s.latest).toBeCloseTo(0.5, 6);
    expect(dgs10.change20d).toBe(0);
    expect(dgs10.source.provider).toBe("treasury.gov");
    expect(new Date(dgs10.source.asOf).toISOString().slice(0, 10)).toBe("2026-12-31");
  });

  it("adds last year's file while the new year's file is still short, so the 20-day change exists in January", async () => {
    vi.useFakeTimers({ now: Date.UTC(2027, 0, 12, 12), toFake: ["Date"] });
    const january = ['Date,"2 Yr","10 Yr"', "01/11/2027,4.70,5.10", "01/08/2027,4.71,5.12"].join("\n");
    const asked = stubFiles({ "par-yield-curve-rates-2027.csv": january, "par-yield-curve-rates-2026.csv": yearFile(2026, 250, 5.0) });
    const { dgs10 } = await getTreasuryYields();
    expect(asked.map((u) => u.slice(-8))).toEqual(["2027.csv", "2026.csv"]);
    expect(dgs10.points[dgs10.points.length - 1]).toEqual({ date: "2027-01-11", value: 5.1 });
    expect(dgs10.points.length).toBe(252);
    expect(dgs10.change1d).toBeCloseTo(-0.02, 6);
    expect(dgs10.change20d).toBeCloseTo(0.1, 6);
  });

  it("uses last year's file when the new year has no file yet", async () => {
    vi.useFakeTimers({ now: Date.UTC(2027, 0, 1, 9), toFake: ["Date"] });
    stubFiles({ "par-real-yield-curve-rates-2026.csv": REAL_2026 });
    const real = await getRealYields();
    expect(real.id).toBe("DFII10");
    expect(real.latest).toBe(2.88);
    expect(real.change1d).toBeCloseTo(0.03, 6);
  });

  it("fails with the reason, and not with an empty series, when neither year can be read", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 12), toFake: ["Date"] });
    stubFiles({});
    await expect(getTreasuryYields()).rejects.toThrow(/HTTP 404/);
    stubFiles({ "par-yield-curve-rates-2026.csv": "<html>maintenance</html>", "par-yield-curve-rates-2025.csv": "<html>maintenance</html>" });
    await expect(getTreasuryYields()).rejects.toThrow(/no par-yield-curve-rates rows/);
  });

  it("fails when the file no longer carries the column it needs", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 12), toFake: ["Date"] });
    stubFiles({ "par-real-yield-curve-rates-2026.csv": yearFile(2026, 120, 5).replace('"10 Yr"', '"Ten Year"') });
    await expect(getRealYields()).rejects.toThrow(/10 YR/);
  });
});
