import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { feedIsStub, feedUrl, fetchHeadlines, isFeed, NewsSourceRefused, parseFeed } from "../lib/newsSource";

const item = (fields: string) => `<item>${fields}</item>`;
const rss = (...items: string[]) =>
  `<?xml version="1.0" encoding="utf-8" ?><rss version="2.0" xmlns:News="https://www.bing.com/news/search"><channel><title>x - BingNews</title>${items.join("")}</channel></rss>`;
const click = (url: string) => `http://www.bing.com/news/apiclick.aspx?ref=FexRss&amp;aid=&amp;tid=abc&amp;url=${encodeURIComponent(url)}&amp;c=1&amp;mkt=en-us`;

describe("the news index's feed", () => {
  test("a story keeps its headline, the publisher's own address, publisher, day and opening words", () => {
    const [h, ...rest] = parseFeed(
      rss(
        item(
          `<title>Acme &amp; Sons names &quot;Jane Doe&quot; chief &#8212; board</title><link>${click("https://www.news.example/story/1?utm_source=bing")}</link>` +
            `<description>The board said <b>so</b> on\n Monday.</description><pubDate>Thu, 03 Dec 2026 15:05:00 GMT</pubDate><News:Source>Example%2c Inc.</News:Source>`
        )
      )
    );
    assert.equal(rest.length, 0);
    assert.deepEqual(h, {
      title: 'Acme & Sons names "Jane Doe" chief — board',
      url: "https://www.news.example/story/1?utm_source=bing",
      source: "Example, Inc.",
      published: new Date("2026-12-03T15:05:00Z").toLocaleDateString("sv-SE"),
      excerpt: "The board said so on Monday.",
    });
  });

  test("an item without a headline, a web address or a date is left out", () => {
    const ok = `<pubDate>Thu, 03 Dec 2026 15:05:00 GMT</pubDate>`;
    const out = parseFeed(
      rss(
        item(`<title></title><link>https://a.example/1</link>${ok}`),
        item(`<title>No date</title><link>https://a.example/2</link>`),
        item(`<title>Bad date</title><link>https://a.example/3</link><pubDate>soon</pubDate>`),
        item(`<title>Script</title><link>javascript:alert(1)</link>${ok}`),
        item(`<title>Click with no target</title><link>http://www.bing.com/news/apiclick.aspx?ref=FexRss</link>${ok}`),
        item(`<title>Click to a script</title><link>${click("javascript:alert(1)")}</link>${ok}`),
        item(`<title><![CDATA[Plain <i>link</i>]]></title><link>https://a.example/7</link>${ok}`)
      )
    );
    assert.deepEqual(out.map((h) => [h.title, h.url, h.source, h.excerpt]), [["Plain link", "https://a.example/7", null, ""]]);
    assert.deepEqual(parseFeed("<rss><channel></channel></rss>"), []);
  });

  test("the address asks the index for a week or a month, and carries only the search", () => {
    delete process.env.CRM_NEWS_FEED_URL;
    const week = new URL(feedUrl('"Jane Doe" "Acme Insurance"', 7));
    assert.equal(week.origin + week.pathname, "https://www.bing.com/news/search");
    assert.deepEqual([...week.searchParams.keys()].sort(), ["format", "q", "qft"]);
    assert.equal(week.searchParams.get("q"), '"Jane Doe" "Acme Insurance"');
    assert.equal(week.searchParams.get("format"), "rss");
    assert.equal(week.searchParams.get("qft"), 'interval="8"');
    assert.equal(new URL(feedUrl("x", 8)).searchParams.get("qft"), 'interval="9"');
  });

  test("only a stub on this machine can stand in for the index (the search holds contacts' names)", () => {
    for (const elsewhere of ["https://evil.example/feed", "http://evil.example/feed", "http://127.0.0.1.evil.example/x", "https://127.0.0.1:9/x", "nonsense"]) {
      process.env.CRM_NEWS_FEED_URL = elsewhere;
      assert.equal(new URL(feedUrl("x", 7)).hostname, "www.bing.com", elsewhere);
      assert.equal(feedIsStub(), false);
    }
    process.env.CRM_NEWS_FEED_URL = "http://127.0.0.1:9/feed";
    assert.equal(new URL(feedUrl("x", 7)).host, "127.0.0.1:9");
    assert.equal(feedIsStub(), true);
    delete process.env.CRM_NEWS_FEED_URL;
  });

  test("isFeed tells a feed from a block page", () => {
    assert.equal(isFeed(rss()), true);
    assert.equal(isFeed("<html><head><title>Sorry...</title></head></html>"), false);
  });
});

describe("asking the index", () => {
  let answer: (req: http.IncomingMessage, res: http.ServerResponse) => void = (_req, res) => res.end(rss());
  const server = http.createServer((req, res) => answer(req, res));
  before(async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    process.env.CRM_NEWS_FEED_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/news/search`;
  });
  after(() => {
    server.close();
    delete process.env.CRM_NEWS_FEED_URL;
  });
  const SECRET = '"Nora Sentinel" "Acme"';

  test("a feed comes back as headlines", async () => {
    let asked = "";
    answer = (req, res) => {
      asked = new URL(req.url ?? "", "http://x").searchParams.get("q") ?? "";
      res.setHeader("content-type", "application/xml");
      res.end(rss(item(`<title>T</title><link>https://a.example/1</link><pubDate>Thu, 03 Dec 2026 15:05:00 GMT</pubDate>`)));
    };
    const out = await fetchHeadlines(SECRET, 7);
    assert.equal(asked, SECRET);
    assert.deepEqual(out.map((h) => h.url), ["https://a.example/1"]);
  });

  test("a rate limit or a block page means stop asking, and an error never repeats the search", async () => {
    const failing: [string, (res: http.ServerResponse) => void, boolean][] = [
      ["429", (res) => ((res.statusCode = 429), res.end("slow down")), true],
      ["403", (res) => ((res.statusCode = 403), res.end("no")), true],
      ["a page", (res) => res.end("<html><title>Sorry...</title></html>"), true],
      ["500", (res) => ((res.statusCode = 500), res.end("oops")), false],
    ];
    for (const [name, respond, refused] of failing) {
      answer = (_req, res) => respond(res);
      await assert.rejects(fetchHeadlines(SECRET, 7), (err: Error) => {
        assert.equal(err instanceof NewsSourceRefused, refused, name);
        assert.doesNotMatch(err.message, /Sentinel|Acme|127\.0\.0\.1/, name);
        return true;
      });
    }
  });

  test("a redirect is never followed: the search goes to the index and nowhere else", async () => {
    let followed = false;
    answer = (req, res) => {
      if ((req.url ?? "").startsWith("/elsewhere")) {
        followed = true;
        res.end(rss());
        return;
      }
      res.statusCode = 302;
      res.setHeader("location", "/elsewhere?" + (req.url ?? "").split("?")[1]);
      res.end();
    };
    await assert.rejects(fetchHeadlines(SECRET, 7), (err: Error) => {
      assert.match(err.message, /couldn't be reached/);
      assert.doesNotMatch(err.message, /Sentinel/);
      return true;
    });
    assert.equal(followed, false);
  });
});
