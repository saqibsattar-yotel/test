/**
 * News feeds: publisher RSS is read without letting the XML parser expand entities (its safety limit
 * rejected legitimate feeds full of escaped HTML), and a feed that fails is reported once, not on every refresh.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { FEEDS, decodeEntities, fetchAllNews, parseFeed } from "../src/providers/news";

const DEF = { url: "https://example.test/rss", publisher: "Example", topics: ["gold" as const] };
const rss = (items: string) => `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>Example</title>${items}</channel></rss>`;
const item = (title: string, link: string, description: string) => `<item><title>${title}</title><link>${link}</link><pubDate>Tue, 01 Dec 2026 10:00:00 GMT</pubDate><description>${description}</description></item>`;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("feed text", () => {
  it("decodes named and numeric character references, and leaves unknown ones as written", () => {
    expect(decodeEntities("Gold &amp; silver &lt;3 &quot;safe haven&quot;")).toBe('Gold & silver <3 "safe haven"');
    expect(decodeEntities("Fed&#8217;s move &#x2014; what&apos;s next&hellip;")).toBe("Fed’s move — what's next…");
    expect(decodeEntities("AT&T; &bogus; &#0; &#xD800; 5 & 6")).toBe("AT&T; &bogus; &#0; &#xD800; 5 & 6");
  });

  it("reads a feed whose descriptions are escaped HTML with thousands of entities", () => {
    // Twelve items of 150 escaped tags each: 3,600 entities, well past the parser's own limit of 1,000.
    const escaped = "&lt;p&gt;Gold rose as the dollar fell.&lt;/p&gt;".repeat(75);
    const xml = rss(Array.from({ length: 12 }, (_, i) => item(`Gold update ${i + 1}`, `https://example.test/a?id=${i + 1}&amp;ref=rss`, escaped)).join(""));
    const items = parseFeed(xml, DEF);
    expect(items).toHaveLength(12);
    expect(items[0].title).toBe("Gold update 1");
    expect(items[0].link).toBe("https://example.test/a?id=1&ref=rss");
    expect(items[0].summary).toMatch(/^Gold rose as the dollar fell\. Gold rose/);
    expect(items[0].summary).not.toMatch(/[<>]|&lt;|&gt;/);
    expect(items[0].relevance).toContain("gold");
    expect(items[0].publishedAt).toBe(Date.UTC(2026, 11, 1, 10));
  });

  it("reads CDATA descriptions and entities inside their markup", () => {
    const xml = rss(item("Silver &amp; gold: the week ahead", "https://example.test/b", "<![CDATA[<p>Silver&#8217;s rally &amp; the Fed</p>]]>"));
    const [it0] = parseFeed(xml, DEF);
    expect(it0.title).toBe("Silver & gold: the week ahead");
    expect(it0.summary).toBe("Silver’s rally & the Fed");
    expect(it0.relevance).toEqual(expect.arrayContaining(["gold", "silver", "fed"]));
  });

  it("never expands an entity a document defines itself", () => {
    const xml = `<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY big "${"x".repeat(2000)}">]>` + rss(item("Gold &big; headline", "https://example.test/c", "text")).replace(/^<\?xml[^>]*\?>/, "");
    const items = parseFeed(xml, DEF);
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe("Gold &big; headline");
  });
});

describe("news refresh", () => {
  it("only reads feeds that are offered for automated reading", () => {
    expect(FEEDS.map((f) => f.publisher)).not.toContain("MINING.com");
    expect(FEEDS.some((f) => f.topics.includes("gold"))).toBe(true);
  });

  it("lists a feed that failed, keeps the others, and reports the failure once across refreshes", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
    vi.spyOn(console, "warn").mockImplementation((line: unknown) => void lines.push(String(line)));
    const blocked = FEEDS[0];
    vi.stubGlobal("fetch", async (url: string) => (url === blocked.url ? new Response("Forbidden", { status: 403 }) : new Response(rss(item(`Headline from ${url}`, `${url}#1`, "text")), { status: 200 })));
    const first = await fetchAllNews();
    const second = await fetchAllNews();
    expect(first.failed).toEqual([blocked.publisher]);
    expect(second.failed).toEqual([blocked.publisher]);
    expect(first.items).toHaveLength(FEEDS.length - 1);
    const reports = lines.filter((l) => l.includes("news feed failed"));
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain(blocked.publisher);
    expect(reports[0]).toContain("HTTP 403");
  });
});
