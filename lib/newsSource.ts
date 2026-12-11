/**
 * News Feed — the news index. The CRM asks it for dated headlines about one
 * person or company at a time, itself: no model runs here, and the only thing
 * sent is the search text built by newsQuery() in lib/newsCore.ts.
 *
 * The index is Bing News's RSS feed: it gives each story's date, publisher,
 * opening words and the publisher's own address, and needs no account.
 */

import { hostOf, localDay, type Headline } from "./newsCore";

/**
 * Who the search text goes to. The id is stored with the owner's choice to
 * turn the daily check on (news.source), so a change of index asks again.
 */
export const NEWS_SOURCE = { id: "bing-news", name: "Bing News", owner: "Microsoft" } as const;

const BING_NEWS = "https://www.bing.com/news/search";
const TIMEOUT_MS = 20_000;
const MAX_BYTES = 2_000_000;

/**
 * Where the feed is asked for. CRM_NEWS_FEED_URL points it at a stub for tests
 * and development, on this machine only: the search text holds contacts'
 * names, so no setting may send it to another host.
 */
function feedBase(): string {
  const raw = (process.env.CRM_NEWS_FEED_URL ?? "").trim();
  if (raw) {
    try {
      const u = new URL(raw);
      if (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost")) return raw;
    } catch {
      /* not an address: use the real index */
    }
  }
  return BING_NEWS;
}

/** True when a stub stands in for the index (tests, development), so look-ups needn't be spaced out. */
export function feedIsStub(): boolean {
  return feedBase() !== BING_NEWS;
}

/** The feed address for one search. Bing's own time filter: "8" is the past 7 days, "9" the past 30. */
export function feedUrl(query: string, days: number): string {
  const u = new URL(feedBase());
  u.searchParams.set("q", query);
  u.searchParams.set("format", "rss");
  u.searchParams.set("qft", `interval="${days <= 7 ? 8 : 9}"`);
  return u.toString();
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] !== "#") return ENTITIES[code.toLowerCase()] ?? whole;
    const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
    return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
  });
}

/** The raw contents of the first <name> element in a fragment ("" when absent). */
function tag(fragment: string, name: string): string {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = fragment.match(new RegExp(`<${esc}\\b[^>]*>([\\s\\S]*?)</${esc}>`, "i"));
  return (m?.[1] ?? "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
}

/** An element's contents as plain text: entities decoded, any markup and control characters dropped. */
function plain(raw: string): string {
  return decodeEntities(raw)
    .replace(/<[^>]*>/g, " ")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Bing links a story through its own click counter; the publisher's address is in its `url` parameter. */
function articleUrl(link: string): string {
  try {
    const u = new URL(link);
    if (/(^|\.)bing\.com$/i.test(u.hostname) && /apiclick/i.test(u.pathname)) return u.searchParams.get("url") ?? "";
    return link;
  } catch {
    return "";
  }
}

/** Bing writes "Acme%2c Inc." for a publisher with a comma in its name. */
function sourceName(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Whether a response is a feed at all (a block page or a consent page is not). */
export function isFeed(xml: string): boolean {
  return /<rss[\s>]/i.test(xml.slice(0, 2000));
}

/** The stories in a feed. An item without a headline, a usable web address or a date is left out. */
export function parseFeed(xml: string): Headline[] {
  const out: Headline[] = [];
  for (const m of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const item = m[1];
    const title = plain(tag(item, "title")).slice(0, 300);
    const url = articleUrl(decodeEntities(tag(item, "link")).trim());
    const when = new Date(decodeEntities(tag(item, "pubDate")).trim());
    if (!title || !hostOf(url) || Number.isNaN(when.getTime())) continue;
    out.push({
      title,
      url,
      source: sourceName(plain(tag(item, "News:Source"))).slice(0, 120) || null,
      published: localDay(when),
      excerpt: plain(tag(item, "description")).slice(0, 500),
    });
  }
  return out;
}

/** The index is turning requests away (rate limit, block page): stop asking for now. */
export class NewsSourceRefused extends Error {}

/**
 * Ask the index for one search. Errors never quote the address or the search
 * text, because they are logged and shown, and the search text is a contact's
 * name.
 */
export async function fetchHeadlines(query: string, days: number): Promise<Headline[]> {
  let res: Response;
  try {
    res = await fetch(feedUrl(query, days), {
      // Never followed elsewhere: the search text goes to the index and nowhere else.
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { "user-agent": "Mozilla/5.0 (compatible; feed reader)", accept: "application/rss+xml, application/xml;q=0.9, text/xml;q=0.8" },
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    const why = name === "TimeoutError" || name === "AbortError" ? `no answer in ${TIMEOUT_MS / 1000} seconds` : "no connection, or it sent the request elsewhere";
    throw new Error(`${NEWS_SOURCE.name} couldn't be reached (${why}).`);
  }
  if (res.status === 429 || res.status === 403) {
    throw new NewsSourceRefused(`${NEWS_SOURCE.name} is turning requests away for now (HTTP ${res.status}). The feed will try again later.`);
  }
  if (!res.ok) throw new Error(`${NEWS_SOURCE.name} answered with an error (HTTP ${res.status}).`);
  if (Number(res.headers.get("content-length")) > MAX_BYTES) throw new Error(`${NEWS_SOURCE.name} sent more than a feed should hold.`);
  const xml = (await res.text()).slice(0, MAX_BYTES);
  if (!isFeed(xml)) {
    throw new NewsSourceRefused(`${NEWS_SOURCE.name} answered with a page instead of a feed, which usually means it is turning requests away. The feed will try again later.`);
  }
  return parseFeed(xml);
}
