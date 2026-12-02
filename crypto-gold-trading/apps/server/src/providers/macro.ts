/**
 * Macro data for the gold workspace.
 *  - US Treasury yields: home.treasury.gov yearly CSV files (keyless, official, daily).
 *  - Real yields: the Treasury's real-yield-curve (TIPS) files, keyless.
 *  - Dollar index: FRED broad dollar index (key) or a SYNTHETIC DXY computed from ECB
 *    reference rates (Frankfurter) using the published ICE DXY weights.
 *  - FRED (key): DGS10, DGS2, DFII10, DTWEXBGS.
 */
import type { DataSource } from "@terminal/core";
import { config } from "../config";
import { fetchJson, fetchText, HttpError } from "../lib/http";

export interface MacroSeries {
  id: string;
  label: string;
  unit: string;
  points: { date: string; value: number }[]; // oldest -> newest
  latest: number;
  change1d: number | null;
  change20d: number | null;
  source: DataSource;
}

const TREASURY_ARCHIVES = "https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rate-archives";
const TREASURY_PAGE = "https://home.treasury.gov/resource-center/data-chart-center/interest-rates";
/** Fewer rows than this in the current year's file (the first months of a year) and last year's file is read too. */
const TREASURY_MIN_ROWS = 90;

type TreasuryRows = Record<string, Record<string, number>>;

/**
 * Reads one of the Treasury's yearly rate files: a header row (`Date,"1 Mo",…,"10 Yr",…`) followed by one
 * row per business day (`12/01/2026,4.30,…`). Returns the rows by ISO date, each a map from the column
 * name in upper case ("10 YR") to its value; cells the Treasury left empty are simply absent.
 * Anything that is not such a file (an error page, for instance) yields no rows.
 */
export function parseTreasuryCsv(csv: string): TreasuryRows {
  const lines = csv.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim().length > 0);
  const cells = (line: string) => line.split(",").map((c) => c.trim().replace(/^"|"$/g, "").trim());
  const header = cells(lines[0] ?? "").map((h) => h.toUpperCase().replace(/\s+/g, " "));
  const rows: TreasuryRows = {};
  if (header[0] !== "DATE") return rows;
  for (const line of lines.slice(1)) {
    const row = cells(line);
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(row[0] ?? "");
    if (!m) continue;
    const values: Record<string, number> = {};
    for (let i = 1; i < header.length; i++) {
      const cell = row[i];
      if (cell === undefined || cell === "") continue;
      const num = Number(cell);
      if (Number.isFinite(num)) values[header[i]] = num;
    }
    if (Object.keys(values).length) rows[`${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`] = values;
  }
  return rows;
}

/**
 * Daily Treasury rates from the yearly files the Treasury publishes (one CSV per calendar year, the
 * current year updated every business day). The current year is read first; last year's file is added
 * while the current one is still short, and stands in when the new year's file does not exist yet (404).
 * Any other failure of the current year's file is an error: last year's rates must never be shown as the latest.
 */
async function treasuryRates(file: "par-yield-curve-rates" | "par-real-yield-curve-rates", now = new Date()): Promise<TreasuryRows> {
  const year = now.getUTCFullYear();
  const load = async (y: number): Promise<TreasuryRows> => parseTreasuryCsv(await fetchText(`${TREASURY_ARCHIVES}/${file}-${y}.csv`, { timeoutMs: 20_000 }));
  let rows: TreasuryRows = {};
  let notPublished: unknown = null;
  try {
    rows = await load(year);
  } catch (err) {
    if (!(err instanceof HttpError && err.status === 404)) throw err;
    notPublished = err;
  }
  if (Object.keys(rows).length < TREASURY_MIN_ROWS) {
    try {
      rows = { ...(await load(year - 1)), ...rows };
    } catch (err) {
      // Early in a year the few rows of the new file are still worth showing without last year's.
      if (!Object.keys(rows).length) throw notPublished instanceof Error ? notPublished : err;
    }
  }
  if (!Object.keys(rows).length) throw new Error(`The Treasury published no ${file} rows for ${year - 1} or ${year}`);
  return rows;
}

function toSeries(id: string, label: string, unit: string, byDate: Record<string, Record<string, number>>, field: string, source: DataSource): MacroSeries {
  const points = Object.entries(byDate)
    .filter(([, r]) => Number.isFinite(r[field]))
    .map(([date, r]) => ({ date, value: r[field] }))
    .sort((a, b) => a.date.localeCompare(b.date));
  // A file without the column would otherwise become a series whose latest value is "not a number".
  if (!points.length) throw new Error(`${source.label}: no "${field}" values in the published file`);
  const latest = points[points.length - 1]?.value ?? NaN;
  const prev = points[points.length - 2]?.value;
  const p20 = points[points.length - 21]?.value;
  return { id, label, unit, points, latest, change1d: prev !== undefined ? latest - prev : null, change20d: p20 !== undefined ? latest - p20 : null, source: { ...source, asOf: points.length ? Date.parse(`${points[points.length - 1].date}T21:00:00Z`) : Date.now() } };
}

export async function getTreasuryYields(): Promise<{ dgs10: MacroSeries; dgs2: MacroSeries; curve2s10s: MacroSeries }> {
  const byDate = await treasuryRates("par-yield-curve-rates");
  const src: DataSource = { provider: "treasury.gov", label: "US Treasury daily par yield curve", fetchedAt: Date.now(), asOf: Date.now(), quality: "live", note: "Official end-of-day constant-maturity yields; published after the US close (T+0 evening / T+1).", url: TREASURY_PAGE };
  const dgs10 = toSeries("DGS10", "US 10-year Treasury yield", "%", byDate, "10 YR", src);
  const dgs2 = toSeries("DGS2", "US 2-year Treasury yield", "%", byDate, "2 YR", src);
  const spread: Record<string, Record<string, number>> = {};
  for (const [d, r] of Object.entries(byDate)) if (Number.isFinite(r["10 YR"]) && Number.isFinite(r["2 YR"])) spread[d] = { S: r["10 YR"] - r["2 YR"] };
  const curve2s10s = toSeries("T10Y2Y", "2s10s curve", "pp", spread, "S", src);
  return { dgs10, dgs2, curve2s10s };
}

export async function getRealYields(): Promise<MacroSeries> {
  const byDate = await treasuryRates("par-real-yield-curve-rates");
  const src: DataSource = { provider: "treasury.gov", label: "US Treasury daily real (TIPS) yield curve", fetchedAt: Date.now(), asOf: Date.now(), quality: "live", note: "10-year real yield from the Treasury real yield curve (TIPS). Official, end-of-day.", url: TREASURY_PAGE };
  return toSeries("DFII10", "US 10-year real yield (TIPS)", "%", byDate, "10 YR", src);
}

/** ICE U.S. Dollar Index formula and weights (public domain methodology). */
export function syntheticDxy(r: { EUR: number; JPY: number; GBP: number; CAD: number; SEK: number; CHF: number }): number {
  // Rates are USD-based (1 USD = r[X] units of X). EURUSD = 1/EUR, GBPUSD = 1/GBP.
  const eurusd = 1 / r.EUR;
  const gbpusd = 1 / r.GBP;
  return 50.14348112 * Math.pow(eurusd, -0.576) * Math.pow(r.JPY, 0.136) * Math.pow(gbpusd, -0.119) * Math.pow(r.CAD, 0.091) * Math.pow(r.SEK, 0.042) * Math.pow(r.CHF, 0.036);
}

export async function getSyntheticDxy(days = 400): Promise<MacroSeries> {
  const end = new Date();
  const start = new Date(end.getTime() - days * 86_400_000);
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  const url = `https://api.frankfurter.dev/v1/${fmt(start)}..${fmt(end)}?base=USD&symbols=EUR,JPY,GBP,CAD,SEK,CHF`;
  const res = await fetchJson<{ rates: Record<string, { EUR: number; JPY: number; GBP: number; CAD: number; SEK: number; CHF: number }> }>(url, { timeoutMs: 20_000 });
  const points = Object.entries(res.rates)
    .filter(([, r]) => ["EUR", "JPY", "GBP", "CAD", "SEK", "CHF"].every((k) => Number.isFinite((r as Record<string, number>)[k])))
    .map(([date, r]) => ({ date, value: syntheticDxy(r) }))
    .sort((a, b) => a.date.localeCompare(b.date));
  const latest = points[points.length - 1]?.value ?? NaN;
  const prev = points[points.length - 2]?.value;
  const p20 = points[points.length - 21]?.value;
  return {
    id: "DXY_SYNTH",
    label: "Synthetic US Dollar Index (ECB reference rates)",
    unit: "index",
    points,
    latest,
    change1d: prev !== undefined ? latest - prev : null,
    change20d: p20 !== undefined ? latest - p20 : null,
    source: { provider: "frankfurter/ecb", label: "SYNTHETIC DXY — ICE weights applied to ECB daily reference rates via Frankfurter", fetchedAt: Date.now(), asOf: points.length ? Date.parse(`${points[points.length - 1].date}T15:00:00Z`) : Date.now(), quality: "proxy", proxy: true, note: "Not the ICE DXY futures/index print. ECB reference rates are set once per business day (~16:00 CET); the level tracks DXY closely but is not identical.", url },
  };
}

export async function getFredSeries(id: string, label: string, unit: string, limit = 400): Promise<MacroSeries> {
  const url = `https://api.stlouisfed.org/fred/series/observations?series_id=${id}&file_type=json&sort_order=desc&limit=${limit}&api_key=${config.FRED_API_KEY}`;
  const res = await fetchJson<{ observations: { date: string; value: string }[] }>(url);
  const points = res.observations
    .map((o) => ({ date: o.date, value: parseFloat(o.value) }))
    .filter((p) => Number.isFinite(p.value))
    .sort((a, b) => a.date.localeCompare(b.date));
  const latest = points[points.length - 1]?.value ?? NaN;
  const prev = points[points.length - 2]?.value;
  const p20 = points[points.length - 21]?.value;
  return { id, label, unit, points, latest, change1d: prev !== undefined ? latest - prev : null, change20d: p20 !== undefined ? latest - p20 : null, source: { provider: "fred", label: `FRED ${id}`, fetchedAt: Date.now(), asOf: points.length ? Date.parse(`${points[points.length - 1].date}T21:00:00Z`) : Date.now(), quality: "live", note: "Federal Reserve Bank of St. Louis FRED; daily series with a one-business-day publication lag.", url: `https://fred.stlouisfed.org/series/${id}` } };
}
