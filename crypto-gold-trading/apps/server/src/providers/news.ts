/**
 * News aggregation from publisher RSS feeds (syndication feeds are published for exactly
 * this purpose). Each item keeps its publisher, timestamp and link.
 */
import { XMLParser } from "fast-xml-parser";
import { hashString } from "@terminal/core";
import { fetchText } from "../lib/http";
import { clearReported, logger, reportOnce } from "../lib/logger";

const log = logger("news");

export type NewsTopic = "crypto" | "gold" | "macro";
/** What the news endpoint can be filtered by: a feed topic, or headlines the keyword rules tag as silver. */
export type NewsFilter = NewsTopic | "silver" | "all";

export interface NewsItem {
  id: string;
  title: string;
  link: string;
  publishedAt: number;
  publisher: string;
  topics: NewsTopic[];
  summary: string | null;
  /** Rule-based relevance tags (keyword rules on the title and summary). */
  relevance: ("gold" | "silver" | "btc" | "eth" | "crypto" | "fed" | "usd" | "geopolitics")[];
}

interface FeedDef {
  url: string;
  publisher: string;
  topics: NewsTopic[];
}

/**
 * Feeds that publishers offer for syndication and that carry dated news. Two earlier entries were dropped:
 * MINING.com refuses automated readers (HTTP 403), and the World Gold Council's site feed lists its web
 * pages (section pages, webinar invitations), not news. Gold and silver headlines come from the two FX
 * publishers below.
 */
export const FEEDS: FeedDef[] = [
  { url: "https://www.coindesk.com/arc/outboundfeeds/rss/", publisher: "CoinDesk", topics: ["crypto"] },
  { url: "https://cointelegraph.com/rss", publisher: "Cointelegraph", topics: ["crypto"] },
  { url: "https://www.theblock.co/rss.xml", publisher: "The Block", topics: ["crypto"] },
  { url: "https://decrypt.co/feed", publisher: "Decrypt", topics: ["crypto"] },
  { url: "https://www.fxstreet.com/rss/news", publisher: "FXStreet", topics: ["gold", "macro"] },
  { url: "https://www.fxempire.com/api/v1/en/articles/rss/news", publisher: "FXEmpire", topics: ["gold", "macro"] },
  { url: "https://www.federalreserve.gov/feeds/press_all.xml", publisher: "Federal Reserve", topics: ["macro"] },
];

/**
 * Entities are not expanded by the XML parser: that removes the whole class of entity-expansion attacks,
 * and its limit of 1,000 expansions per document rejected legitimate feeds whose descriptions are escaped
 * HTML (the World Gold Council feed has about 3,000 of them). Character references are decoded below instead.
 */
const parser = new XMLParser({ ignoreAttributes: false, cdataPropName: "__cdata", parseTagValue: false, processEntities: false });

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", ndash: "–", mdash: "—", hellip: "…", euro: "€", pound: "£", copy: "©", reg: "®", trade: "™" };

/** Decodes character references (`&amp;`, `&#8217;`, `&#x2019;` and a few common named ones) in one pass. Unknown ones are left as written. */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (whole: string, ref: string) => {
    if (ref[0] !== "#") return NAMED_ENTITIES[ref.toLowerCase()] ?? whole;
    const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole;
  });
}

function text(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (typeof o.__cdata === "string") return o.__cdata;
    if (typeof o["#text"] === "string") return o["#text"] as string;
    if (typeof o["@_href"] === "string") return o["@_href"] as string;
  }
  return String(v);
}

/** Plain text of a feed field: escaped markup is unescaped first, tags are dropped, then what the markup itself had escaped is decoded. */
function strip(html: string): string {
  return decodeEntities(decodeEntities(html).replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

export function tagNews(title: string, summary: string): NewsItem["relevance"] {
  const s = `${title} ${summary}`.toLowerCase();
  const out: NewsItem["relevance"] = [];
  if (/\bgold\b|xau|bullion|precious metal/.test(s)) out.push("gold");
  // "silver" as a word (not Silvergate, not a surname prefix), the XAG code, or the metals as a group.
  if (/\bsilver\b|\bxag|precious metal/.test(s)) out.push("silver");
  if (/bitcoin|\bbtc\b/.test(s)) out.push("btc");
  if (/ethereum|\beth\b/.test(s)) out.push("eth");
  if (/crypto|altcoin|stablecoin|defi|solana|xrp|binance|coinbase/.test(s) || out.includes("btc") || out.includes("eth")) out.push("crypto");
  if (/\bfed\b|fomc|powell|federal reserve|rate cut|rate hike|interest rate|treasury yield/.test(s)) out.push("fed");
  if (/dollar|dxy|greenback/.test(s)) out.push("usd");
  if (/war|sanction|geopolit|missile|ceasefire|tariff|conflict|nato|election/.test(s)) out.push("geopolitics");
  return out;
}

export function parseFeed(xml: string, def: FeedDef): NewsItem[] {
  const doc = parser.parse(xml);
  const items: Record<string, unknown>[] = doc?.rss?.channel?.item ? (Array.isArray(doc.rss.channel.item) ? doc.rss.channel.item : [doc.rss.channel.item]) : doc?.feed?.entry ? (Array.isArray(doc.feed.entry) ? doc.feed.entry : [doc.feed.entry]) : [];
  const out: NewsItem[] = [];
  for (const it of items) {
    const title = strip(text(it.title));
    const linkRaw = it.link;
    const link = decodeEntities(Array.isArray(linkRaw) ? text(linkRaw[0]) : text(linkRaw)).trim();
    const dateRaw = text(it.pubDate ?? it.published ?? it.updated ?? it["dc:date"]);
    const publishedAt = Date.parse(dateRaw);
    if (!title || !link || !Number.isFinite(publishedAt)) continue;
    const summary = strip(text(it.description ?? it.summary ?? it["content:encoded"] ?? "")).slice(0, 280) || null;
    out.push({ id: `n_${hashString(link)}`, title, link, publishedAt, publisher: def.publisher, topics: def.topics, summary, relevance: tagNews(title, summary ?? "") });
  }
  return out;
}

export async function fetchAllNews(): Promise<{ items: NewsItem[]; failed: string[] }> {
  const results = await Promise.allSettled(FEEDS.map(async (f) => parseFeed(await fetchText(f.url, { timeoutMs: 12_000, retries: 1 }), f)));
  const items: NewsItem[] = [];
  const failed: string[] = [];
  results.forEach((r, i) => {
    const { publisher } = FEEDS[i];
    if (r.status === "fulfilled") {
      items.push(...r.value);
      clearReported(`news-feed:${publisher}`);
    } else {
      failed.push(publisher);
      // The page lists the feeds that failed on every load; the terminal is told once an hour per feed.
      reportOnce(`news-feed:${publisher}`, () => log.warn(`news feed failed: ${publisher} (${r.reason instanceof Error ? r.reason.message : String(r.reason)})`), 3_600_000);
    }
  });
  const seen = new Set<string>();
  const dedup = items.filter((i) => (seen.has(i.link) ? false : (seen.add(i.link), true)));
  dedup.sort((a, b) => b.publishedAt - a.publishedAt);
  return { items: dedup.slice(0, 200), failed };
}
