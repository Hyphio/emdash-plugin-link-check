// Run: node --test --experimental-strip-types plugins/emdash-link-check/src/core.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkLink, classify, extractLinks, isCheckable, parseSitemap, settle } from "./core.ts";
import { strings } from "./i18n.ts";

test("extractLinks: absolute, once each, no fragments, no other schemes", () => {
  const html = `<a href="/a#x">A</a><a href='/a'>again</a><a href="mailto:x@y.z">m</a><a href="javascript:void(0)">j</a>
    <a href="https://example.com/p?q=1&amp;r=2">E</a><img src="/i.png"><a data-x=it's href="/ok">ok</a>`;
  const found = extractLinks(html, "https://site.test/blog/post/");
  assert.deepEqual(
    found.map((l) => l.url),
    ["https://site.test/a", "https://example.com/p?q=1&r=2", "https://site.test/i.png", "https://site.test/ok"],
  );
  assert.equal(found[2]!.kind, "image");
});

test("extractLinks: a quoted '>' does not end the tag, <base href> is honoured", () => {
  const html = `<base href="https://cdn.test/dir/"><a title=">" href="x">x</a>`;
  assert.deepEqual(extractLinks(html, "https://site.test/").map((l) => l.url), ["https://cdn.test/dir/x"]);
});

test("isCheckable refuses private hosts, IPs, odd ports and credentials", () => {
  for (const u of ["http://localhost/", "http://127.0.0.1/", "https://10.0.0.1/", "http://[::1]/", "https://a.internal/", "http://localhost.localdomain/", "http://ip6-localhost.localdomain./", "https://host/", "https://a.com:8080/", "https://u:p@a.com/", "ftp://a.com/"])
    assert.equal(isCheckable(u), false, u);
  for (const u of ["https://example.com/", "http://a.b.co.uk/x?y=1", "https://a.com:443/"]) assert.equal(isCheckable(u), true, u);
});

test("isCheckable refuses wildcard DNS names that resolve to the address inside them", () => {
  for (const u of ["http://127.0.0.1.nip.io/", "https://10.0.0.1.sslip.io/x", "http://127-0-0-1.traefik.me/", "https://app.localtest.me/"]) assert.equal(isCheckable(u), false, u);
});

test("classify and settle", () => {
  assert.equal(classify(200), "ok");
  assert.equal(classify(301), "ok");
  assert.equal(classify(404), "broken");
  assert.equal(classify(410), "broken");
  for (const s of [401, 403, 429, 500, 503]) assert.equal(classify(s), "unsure");
  assert.equal(classify(null), "unsure");
  assert.equal(settle(null, { state: "unsure", status: 0, error: "network" }), "unsure");
  assert.equal(settle("unsure", { state: "unsure", status: 0, error: "network" }, "network"), "broken");
  assert.equal(settle("unsure", { state: "unsure", status: 0, error: "network" }), "unsure");
  assert.equal(settle("unsure", { state: "unsure", status: 403 }), "unsure");
  assert.equal(settle("broken", { state: "unsure", status: 0, error: "network" }), "broken");
  assert.equal(settle("broken", { state: "ok", status: 200 }), "ok");
});

test("extractLinks: a long <base href> is not copied into every link", () => {
  const html = `<base href="https://x.test/${"a".repeat(3000)}/"><a href="1">r</a><a href="https://a.test/ok">a</a>`;
  assert.deepEqual(extractLinks(html, "https://site.test/").map((l) => l.url), ["https://a.test/ok"]);
  const near = `<base href="https://x.test/${"a".repeat(1950)}/"><a href="1">r</a><a href="${"b".repeat(100)}">long</a>`;
  assert.equal(extractLinks(near, "https://site.test/").length, 1);
});

test("parseSitemap reads urls and tells an index", () => {
  assert.deepEqual(parseSitemap(`<urlset><url><loc>https://a.test/1</loc></url><url><loc> https://a.test/2?a=1&amp;b=2 </loc></url></urlset>`), {
    index: false,
    urls: ["https://a.test/1", "https://a.test/2?a=1&b=2"],
  });
  assert.equal(parseSitemap(`<sitemapindex><sitemap><loc>https://a.test/s.xml</loc></sitemap></sitemapindex>`).index, true);
});

test("checkLink: HEAD then GET fallback, errors become unsure", async () => {
  const calls: string[] = [];
  const fake = (async (_u: string, init: RequestInit) => {
    calls.push(String(init.method));
    return new Response(null, { status: init.method === "HEAD" ? 405 : 200 });
  }) as unknown as typeof fetch;
  assert.deepEqual(await checkLink("https://a.com/x", { fetch: fake }), { state: "ok", status: 200 });
  assert.deepEqual(calls, ["HEAD", "GET"]);
  const gone = (async () => new Response(null, { status: 404 })) as unknown as typeof fetch;
  assert.equal((await checkLink("https://a.com/x", { fetch: gone })).state, "broken");
  const boom = (async () => {
    throw new TypeError("fail");
  }) as unknown as typeof fetch;
  assert.deepEqual(await checkLink("https://a.com/x", { fetch: boom }), { state: "unsure", status: 0, error: "network" });
  assert.equal((await checkLink("http://127.0.0.1/", { fetch: fake })).error, "not-checkable");
});

test("checkLink: a status outside 200-599 through EmDash's sandbox wrapper is never broken", async () => {
  // The real wrapper: LinkedIn's 999 makes its `new Response` throw a RangeError.
  const { pluginHttpResponseFromWire } = await import(new URL("../node_modules/emdash/dist/plugins/http-wire.mjs", import.meta.url).href);
  const wired = (statusOf: (method: string) => number, calls: string[] = []) =>
    (async (u: string, init: RequestInit) => {
      calls.push(String(init.method));
      return pluginHttpResponseFromWire({ status: statusOf(String(init.method)), statusText: "", headers: [], body: [], finalUrl: u, redirected: false });
    }) as unknown as typeof fetch;
  const url = "https://www.linkedin.com/in/x";
  const first = await checkLink(url, { fetch: wired(() => 999) });
  const second = await checkLink(url, { fetch: wired(() => 999) });
  assert.equal(settle(settle(null, first), second, first.error), "unsure");
  assert.deepEqual(first, { state: "unsure", status: 0, error: "odd-status" });
  // A link an earlier version called broken recovers.
  assert.equal(settle("broken", second, "network"), "unsure");
  // Refused on HEAD only: GET is still tried, as after any other refusal.
  const calls: string[] = [];
  assert.deepEqual(await checkLink(url, { fetch: wired((m) => (m === "HEAD" ? 999 : 200), calls) }), { state: "ok", status: 200 });
  assert.deepEqual(calls, ["HEAD", "GET"]);
  // Hyphio's own scheduler gets the raw status.
  const raw = (async () => ({ status: 999, headers: new Headers(), body: null })) as unknown as typeof fetch;
  assert.deepEqual(await checkLink(url, { fetch: raw }), { state: "unsure", status: 999 });
  for (const lang of ["en", "vi"]) assert.ok(strings(lang).answers["odd-status"], lang);
});
