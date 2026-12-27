// Run: node --test --experimental-strip-types tests/*.test.ts  (from plugins/emdash-link-check)
// A scan end to end against an in-memory context, and the admin page against EmDash's own Block Kit validator.
import assert from "node:assert/strict";
import { test } from "node:test";
import { validateBlocks } from "@emdash-cms/blocks";
import plugin from "../src/plugin.ts";
import { linksInData } from "../src/content.ts";
import { checkLink } from "../src/core.ts";

type Row = Record<string, unknown>;
function fakeCtx(entries: Record<string, { id: string; slug: string; data: Record<string, unknown> }[]>, answers: Record<string, number>) {
  const kv = new Map<string, unknown>();
  const rows = new Map<string, Row>();
  const match = (r: Row, where: Row) => Object.entries(where).every(([k, v]) => (v && typeof v === "object" ? (r[k] as number) < (v as { lt: number }).lt : r[k] === v));
  const calls: string[] = [];
  const ctx = {
    site: { name: "t", url: "https://site.test", locale: "en" },
    kv: { get: async (k: string) => kv.get(k) ?? null, set: async (k: string, v: unknown) => void kv.set(k, v), delete: async (k: string) => kv.delete(k) },
    cron: { schedule: async (n: string, o: { schedule: string }) => void calls.push(`schedule ${n} ${o.schedule}`), cancel: async (n: string) => void calls.push(`cancel ${n}`) },
    schema: { listCollections: async () => Object.keys(entries).map((slug) => ({ slug, hidden: false })) },
    content: {
      list: async (slug: string) => ({ items: entries[slug] ?? [], hasMore: false }),
      getPublicUrl: async (slug: string, id: string) => `https://site.test/${slug}/${id}/`,
    },
    http: {
      fetch: async (url: string) => {
        const status = answers[url] ?? 200;
        if (status === 0) throw new TypeError("no host");
        return new Response(null, { status });
      },
    },
    storage: {
      links: {
        getMany: async (ids: string[]) => new Map(ids.filter((i) => rows.has(i)).map((i) => [i, rows.get(i)!])),
        putMany: async (items: { id: string; data: Row }[]) => items.forEach((i) => rows.set(i.id, i.data)),
        deleteMany: async (ids: string[]) => ids.forEach((i) => rows.delete(i)),
        query: async ({ where, limit }: { where: Row; limit: number }) => { const found = [...rows].filter(([, r]) => match(r, where)); return { items: found.slice(0, limit).map(([id, data]) => ({ id, data })), hasMore: found.length > limit }; },
        count: async (where: Row) => [...rows.values()].filter((r) => match(r, where)).length,
      },
    },
  };
  return { ctx, kv, rows, calls };
}
const tick = (ctx: unknown) => (plugin.hooks!.cron as unknown as (e: unknown, c: unknown) => Promise<void>)({ name: "link-check-tick", scheduledAt: "" }, ctx);
const admin = (ctx: unknown, input?: unknown, locale?: string) => (plugin.routes!.admin!.handler as unknown as (r: unknown, c: unknown) => Promise<{ blocks: unknown[]; toast?: { message: string } }>)({ input, ui: locale ? { locale } : undefined }, ctx);

test("linksInData reads Portable Text marks, HTML and Markdown strings", () => {
  const data = {
    body: [{ _type: "block", markDefs: [{ _type: "link", href: "https://a.test/x#top" }], children: [{ text: "x" }] }, { _type: "image", src: "/img/p.png" }],
    html: '<p><a href="/internal">in</a></p>',
    note: "see [docs](https://b.test/docs) and mailto:x@y.z",
  };
  const urls = linksInData(data, "https://site.test").map((l) => l.url).sort();
  assert.deepEqual(urls, ["https://a.test/x", "https://b.test/docs", "https://site.test/img/p.png", "https://site.test/internal"]);
});

test("a scan collects links, checks them, ends and schedules the next week", async () => {
  const { ctx, kv, rows } = fakeCtx(
    { posts: [{ id: "1", slug: "one", data: { body: [{ markDefs: [{ _type: "link", href: "https://ok.example.com/a" }, { _type: "link", href: "https://gone.example.com/b" }, { _type: "link", href: "https://blocked.example.com/c" }] }] } }] },
    { "https://gone.example.com/b": 404, "https://blocked.example.com/c": 403 },
  );
  await plugin.hooks!["plugin:activate" as never] && (await (plugin.hooks!["plugin:activate"] as unknown as (e: unknown, c: unknown) => Promise<void>)({}, ctx));
  await kv.set("requested", Date.now());
  for (let i = 0; i < 6 && (kv.has("scan") || i === 0 || kv.has("requested")); i++) await tick(ctx);
  assert.equal(rows.size, 3);
  const states = Object.fromEntries([...rows.values()].map((r) => [new URL(r.url as string).host, r.state]));
  assert.deepEqual(states, { "ok.example.com": "ok", "gone.example.com": "broken", "blocked.example.com": "unsure" });
  const last = kv.get("last") as { ok: number; broken: number; unsure: number };
  assert.deepEqual([last.ok, last.broken, last.unsure], [1, 1, 1]);
  assert.ok((kv.get("next") as number) > Date.now() + 6 * 86_400_000);
  assert.equal(kv.has("scan"), false);
});

test("the admin page is valid Block Kit and lists the broken link", async () => {
  const { ctx, kv, rows } = fakeCtx({ posts: [] }, {});
  rows.set("a", { url: "https://gone.example.com/b", kind: "link", page: "https://site.test/posts/1/", state: "broken", status: 404, scan: 1, prev: null, checkedAt: 1 });
  kv.set("last", { finishedAt: Date.now(), ok: 4, broken: 1, unsure: 0, entries: 3 });
  const page = await admin(ctx);
  assert.equal(validateBlocks(page.blocks as never).valid, true);
  assert.match(JSON.stringify(page.blocks), /gone\.example\.com/);
  const queued = await admin(ctx, { type: "block_action", action_id: "scan_now" });
  assert.equal(typeof kv.get("requested"), "number");
  assert.equal(validateBlocks(queued.blocks as never).valid, true);
});

test("the admin page follows the admin's language: Vietnamese, else English", async () => {
  const { ctx } = fakeCtx({ posts: [] }, {});
  const vi = await admin(ctx, { type: "block_action", action_id: "scan_now" }, "vi-VN");
  assert.equal(validateBlocks(vi.blocks as never).valid, true);
  assert.match(JSON.stringify(vi.blocks), /Link hỏng/);
  assert.match(vi.toast!.message, /Đã xếp lịch/);
  assert.match(JSON.stringify((await admin(ctx, undefined, "fr")).blocks), /Broken links/);
});

// PERF-648, PERF-649: a sandboxed run gets about 30 calls; a big site and redirecting links stay inside it.
test("no run makes more than 30 calls, and a scan of many redirecting links still ends", async () => {
  const marks = (i: number) => [{ markDefs: [{ _type: "link", href: `https://h${i}.example.com/a` }] }];
  const entries = Array.from({ length: 18 }, (_, i) => ({ id: String(i), slug: `p${i}`, data: { body: marks(i) } }));
  const { ctx, kv } = fakeCtx({ posts: entries }, {});
  ctx.http.fetch = async (url: string) =>
    url.endsWith("/a") ? new Response(null, { status: 301, headers: { location: url.replace(/a$/, "b") } }) : new Response(null, { status: 200 });
  let calls = 0;
  const count = (o: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(o)) if (typeof v === "function") o[k] = (...args: unknown[]) => (calls++, (v as (...a: unknown[]) => unknown)(...args));
  };
  for (const o of [ctx.kv, ctx.content, ctx.http, ctx.schema, ctx.storage.links]) count(o as Record<string, unknown>);
  await kv.set("requested", Date.now());
  for (let i = 0; i < 20 && !kv.has("last"); i++) {
    calls = 0;
    await tick(ctx);
    assert.ok(calls <= 30, `run ${i}: ${calls} calls`);
  }
  assert.equal((kv.get("last") as { ok: number }).ok, 18);
});

test("the site's own links fill a run; another host still gets 3 a run", async () => {
  const hrefs = [...Array(10)].map((_, i) => `https://mysite.example.com/p/${i}`).concat([...Array(10)].map((_, i) => `https://other.example.com/${i}`));
  const { ctx, kv, rows } = fakeCtx({ posts: [{ id: "1", slug: "one", data: { body: [{ markDefs: hrefs.map((href) => ({ _type: "link", href })) }] } }] }, {});
  ctx.site.url = "https://mysite.example.com";
  await kv.set("requested", Date.now());
  // Collect, then stop after the first check run.
  for (let i = 0; i < 6 && ![...rows.values()].some((r) => r.state !== "pending"); i++) await tick(ctx);
  const checked = (host: string) => [...rows.values()].filter((r) => new URL(r.url as string).host === host && r.state !== "pending").length;
  assert.equal(checked("mysite.example.com"), 10);
  assert.equal(checked("other.example.com"), 3);
});

test("links to the site's other spelling (www) count as its own", async () => {
  const hrefs = [...Array(10)].map((_, i) => `https://www.mysite.example.com/p/${i}`);
  const { ctx, kv, rows } = fakeCtx({ posts: [{ id: "1", slug: "one", data: { body: [{ markDefs: hrefs.map((href) => ({ _type: "link", href })) }] } }] }, {});
  ctx.site.url = "https://mysite.example.com";
  await kv.set("requested", Date.now());
  for (let i = 0; i < 6 && ![...rows.values()].some((r) => r.state !== "pending"); i++) await tick(ctx);
  assert.equal([...rows.values()].filter((r) => r.state !== "pending").length, 10);
});

// PERF-721: links that left the content are deleted many batches a run, not 100 every 10 minutes.
test("2,500 gone links are removed in three runs, inside the call budget", async () => {
  const { ctx, kv, rows } = fakeCtx({ posts: [] }, {});
  for (let i = 0; i < 2500; i++) rows.set(`g${i}`, { url: `https://x.example.com/${i}`, state: "ok", scan: 1 });
  const query = ctx.storage.links.query;
  ctx.storage.links.query = async (q: { where: Record<string, unknown>; limit: number }) => {
    if (!(q.where.scan as { lt?: number } | undefined)?.lt) return query(q);
    const { limit } = q;
    const ids = [...rows.keys()].filter((k) => k.startsWith("g"));
    return { items: ids.slice(0, limit).map((id) => ({ id, data: rows.get(id) })), hasMore: ids.length > limit };
  };
  ctx.storage.links.deleteMany = async (ids: string[]) => ids.forEach((id) => rows.delete(id));
  await kv.set("requested", Date.now());
  let runs = 0;
  while (!kv.has("last") && runs < 8) (await tick(ctx), runs++);
  assert.ok(runs <= 5, `${runs} runs`);
  assert.equal([...rows.keys()].filter((k) => k.startsWith("g")).length, 0);
});

// COST-544: an address past 2,000 characters is not stored or checked, as in the page scan.
test("linksInData leaves out runaway addresses", () => {
  const found = linksInData({ href: `https://a.example/${"é".repeat(400)}`, url: "https://a.example/ok" }, "https://a.example/");
  assert.deepEqual(found.map((l) => l.url), ["https://a.example/ok"]);
});

// COST-548: a link shared by many posts is met again by later runs of the same scan: its row is not written again.
test("a link already stored by this scan is not written again", async () => {
  const data = { body: [{ markDefs: [{ _type: "link", href: "https://shared.example.com/a" }] }] };
  const entries = Array.from({ length: 900 }, (_, i) => ({ id: String(i), slug: `p${i}`, data }));
  const { ctx, kv } = fakeCtx({ posts: entries }, {});
  let written = 0;
  const putMany = ctx.storage.links.putMany;
  ctx.storage.links.putMany = async (items) => {
    written += items.length;
    await putMany(items);
  };
  await kv.set("requested", Date.now());
  for (let i = 0; i < 60 && !kv.has("last"); i++) await tick(ctx);
  assert.equal((kv.get("last") as { ok: number }).ok, 1);
  assert.equal(written, 2, "stored once when collected, once when checked");
});

test("a scan stores at most 5,000 links and says so (SEC-873)", async () => {
  const links = (from: number) => Array.from({ length: 200 }, (_, i) => ({ _type: "link", href: `https://h${from + i}.example.com/` }));
  const posts = Array.from({ length: 30 }, (_, n) => ({ id: String(n), slug: `p${n}`, data: { body: [{ markDefs: links(n * 200) }] } }));
  const { ctx, kv, rows } = fakeCtx({ posts }, {});
  for (let i = 0; i < 40 && (kv.get("scan") as { phase?: string } | undefined)?.phase !== "check"; i++) await tick(ctx);
  assert.equal(rows.size, 5000);
  assert.equal((kv.get("scan") as { capped?: boolean }).capped, true);
});

test("a redirect loop is not reported as working (SEC-871)", async () => {
  const loop = (async () => new Response(null, { status: 302, headers: { location: "/loop" } })) as unknown as typeof fetch;
  assert.deepEqual(await checkLink("https://a.example.com/loop", { fetch: loop }), { state: "unsure", status: 0, error: "too-many-redirects" });
});

// OBS-814: the stalled "Check now" scan was dropped and not started again until the weekly date.
test("a stalled scan is started again at once", async () => {
  const { ctx, kv } = fakeCtx({ posts: [] }, {});
  kv.set("scan", { id: 1, at: Date.now() - 4 * 86_400_000, phase: "collect", collections: ["posts"], ci: 0, entries: 0 });
  kv.set("next", Date.now() + 5 * 86_400_000);
  const before = Date.now();
  await tick({ ...ctx, log: { warn: () => {} } });
  const scan = kv.get("scan") as { id: number } | undefined;
  // Started anew: a scan of this moment, or one already finished, which moved the weekly date to 7 days ahead.
  assert.ok((scan && scan.id >= before) || (kv.get("next") as number) > before + 6 * 86_400_000);
});

// OBS-815: "//host/x" and "HTTPS://host/x" under a link key were never checked.
test("linksInData reads protocol-relative and upper-case addresses", () => {
  const found = linksInData({ a: { href: "//other.example.org/x" }, b: { href: "HTTPS://other.example.org/y" } }, "https://me.example.com/");
  assert.deepEqual(found.map((l) => l.url).sort(), ["https://other.example.org/x", "https://other.example.org/y"]);
});
