// Run: node --test --experimental-strip-types tests/*.test.ts  (from plugins/emdash-link-check)
// A scan end to end against an in-memory context, and the admin page against EmDash's own Block Kit validator.
import assert from "node:assert/strict";
import { test } from "node:test";
import { validateBlocks } from "@emdash-cms/blocks";
import plugin from "../src/plugin.ts";
import { linksInData } from "../src/content.ts";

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
        query: async ({ where, limit }: { where: Row; limit: number }) => ({ items: [...rows].filter(([, r]) => match(r, where)).slice(0, limit).map(([id, data]) => ({ id, data })), hasMore: false }),
        count: async (where: Row) => [...rows.values()].filter((r) => match(r, where)).length,
      },
    },
  };
  return { ctx, kv, rows, calls };
}
const tick = (ctx: unknown) => (plugin.hooks!.cron as unknown as (e: unknown, c: unknown) => Promise<void>)({ name: "link-check-tick", scheduledAt: "" }, ctx);
const admin = (ctx: unknown, input?: unknown) => (plugin.routes!.admin!.handler as unknown as (r: unknown, c: unknown) => Promise<{ blocks: unknown[] }>)({ input }, ctx);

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
