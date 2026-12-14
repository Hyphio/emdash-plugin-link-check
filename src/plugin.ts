// Broken link checker for EmDash (sandboxed plugin). A scan has two phases, both done in small slices because a sandboxed
// plugin may make only about 30 requests per run:
//   collect: read the published entries of each collection a page at a time and store the links they hold;
//   check:   ask each stored address once (HEAD, then GET when HEAD is refused) and keep the verdict.
// A scan starts when the admin presses "Check now" or a week after the last one. State lives in plugin KV (`scan`, `last`,
// `next`, `requested`) and the `links` storage collection (see emdash-plugin.jsonc).
import type { PluginContext, SandboxedPlugin } from "emdash/plugin";
import { checkLink, isCheckable, settle, type LinkState } from "./core.ts";
import { idOf, linksInData } from "./content.ts";


// Block Kit JSON written by hand: importing @emdash-cms/blocks would bundle its React renderer (the bundle limit is
// 256 KB). tests/plugin.test.ts checks every response against that package's validator.
type Col = { key: string; label: string };
const blocks = {
  header: (text: string) => ({ type: "header", text }),
  section: (text: string) => ({ type: "section", text }),
  context: (text: string) => ({ type: "context", text }),
  stats: (items: { label: string; value: string }[]) => ({ type: "stats", items }),
  actions: (elements: unknown[]) => ({ type: "actions", elements }),
  table: (o: { columns: Col[]; rows: Record<string, string>[]; pageActionId: string; emptyText: string }) => ({ type: "table", columns: o.columns, rows: o.rows, page_action_id: o.pageActionId, empty_text: o.emptyText }),
};
const elements = { button: (actionId: string, label: string) => ({ type: "button", action_id: actionId, label }) };

const TASK = "link-check-tick";
/** Cron expression, evaluated in UTC: every ten minutes. */
const SCHEDULE = "*/10 * * * *";
const WEEK_MS = 7 * 86_400_000;
const PAGE_SIZE = 25;
/** Entries pages read in one run, and addresses requested in one run (the runner allows about 30 requests). */
const PAGES_PER_RUN = 3;
const CHECKS_PER_RUN = 18;
const PER_HOST_PER_RUN = 3;
const LIST_MAX = 50;

type Scan = { id: number; phase: "collect" | "check"; collections: string[]; ci: number; cursor?: string; entries: number };
type LinkRow = { url: string; kind: string; page: string; state: "pending" | LinkState; prev: LinkState | null; status: number; error?: string; checkedAt: number; scan: number };
type Last = { finishedAt: number; ok: number; broken: number; unsure: number; entries: number };

const plugin: SandboxedPlugin = {
  hooks: {
    "plugin:activate": async (_event, ctx) => {
      await ctx.cron?.schedule(TASK, { schedule: SCHEDULE });
    },
    "plugin:deactivate": async (_event, ctx) => {
      await ctx.cron?.cancel(TASK);
    },
    cron: async (event, ctx) => {
      if (event.name !== TASK) return;
      await tick(ctx);
    },
  },
  routes: {
    admin: {
      handler: async (routeCtx, ctx) => {
        const input = routeCtx.input as { type?: string; action_id?: string } | undefined;
        let toast: { message: string; type: "success" } | undefined;
        if (input?.type === "block_action" && input.action_id === "scan_now") {
          const scan = await ctx.kv.get<Scan>("scan");
          if (!scan) {
            await ctx.kv.set("requested", Date.now());
            toast = { message: "Check queued. Results show within the hour.", type: "success" };
          }
        }
        return { blocks: await page(ctx), ...(toast && { toast }) };
      },
    },
  },
};
export default plugin;

type Ctx = PluginContext;

async function tick(ctx: Ctx): Promise<void> {
  let scan = await ctx.kv.get<Scan>("scan");
  if (!scan) {
    const [requested, next] = await Promise.all([ctx.kv.get<number>("requested"), ctx.kv.get<number>("next")]);
    if (!requested && next && Date.now() < next) return;
    const collections = (await ctx.schema!.listCollections()).filter((c) => !c.hidden).map((c) => c.slug);
    scan = { id: Date.now(), phase: "collect", collections, ci: 0, entries: 0 };
    await ctx.kv.delete("requested");
  }
  if (scan.phase === "collect") scan = await collect(ctx, scan);
  if (scan.phase === "check") {
    await check(ctx, scan);
    return;
  }
  await ctx.kv.set("scan", scan);
}

/** Reads up to PAGES_PER_RUN pages of entries and stores their links. Moves to `check` after the last collection. */
async function collect(ctx: Ctx, scan: Scan): Promise<Scan> {
  for (let n = 0; n < PAGES_PER_RUN; n++) {
    const slug = scan.collections[scan.ci];
    if (slug === undefined) return { ...scan, phase: "check" };
    const result = await ctx.content!.list(slug, { limit: PAGE_SIZE, cursor: scan.cursor, where: { status: "published" } });
    const found = new Map<string, LinkRow>();
    for (const item of result.items) {
      const page = (await ctx.content!.getPublicUrl?.(slug, item.id).catch(() => null)) ?? `${slug}/${item.slug ?? item.id}`;
      for (const l of linksInData(item.data, ctx.site.url)) {
        if (isCheckable(l.url) && !found.has(l.url)) found.set(l.url, { url: l.url, kind: l.kind, page, state: "pending", prev: null, status: 0, checkedAt: 0, scan: scan.id });
      }
    }
    const ids = new Map<string, string>();
    for (const url of found.keys()) ids.set(await idOf(url), url);
    const old = await ctx.storage.links!.getMany([...ids.keys()]);
    const rows = new Map<string, LinkRow>();
    for (const [id, url] of ids) {
      const row = found.get(url)!;
      const before = old.get(id) as LinkRow | undefined;
      rows.set(id, before ? { ...before, scan: scan.id, state: "pending", prev: before.state === "pending" ? before.prev : before.state, page: before.page } : row);
    }
    if (rows.size) await ctx.storage.links!.putMany([...rows].map(([id, data]) => ({ id, data })));
    scan = { ...scan, entries: scan.entries + result.items.length, cursor: result.hasMore ? result.cursor : undefined };
    if (!result.hasMore) scan = { ...scan, ci: scan.ci + 1, cursor: undefined };
    if (scan.ci >= scan.collections.length) return { ...scan, phase: "check" };
  }
  return scan;
}

/** Checks up to CHECKS_PER_RUN pending links. Returns true when the scan ended. */
async function check(ctx: Ctx, scan: Scan): Promise<boolean> {
  const pending = await ctx.storage.links!.query({ where: { scan: scan.id, state: "pending" }, limit: 100 });
  if (!pending.items.length) {
    await finish(ctx, scan);
    return true;
  }
  const perHost = new Map<string, number>();
  const todo: { id: string; data: LinkRow }[] = [];
  for (const it of pending.items as { id: string; data: LinkRow }[]) {
    const host = new URL(it.data.url).host;
    if ((perHost.get(host) ?? 0) >= PER_HOST_PER_RUN) continue;
    perHost.set(host, (perHost.get(host) ?? 0) + 1);
    todo.push(it);
    if (todo.length >= CHECKS_PER_RUN) break;
  }
  const fetchVia = ((url: string, init?: RequestInit) => ctx.http!.fetch(url, init)) as typeof fetch;
  const done = await Promise.all(
    todo.map(async (it) => {
      const r = await checkLink(it.data.url, { fetch: fetchVia, timeoutMs: 6000 });
      return { id: it.id, data: { ...it.data, state: settle(it.data.prev, r), status: r.status, error: r.error, checkedAt: Date.now() } as LinkRow };
    }),
  );
  await ctx.storage.links!.putMany(done);
  await ctx.kv.set("scan", scan);
  return false;
}

async function finish(ctx: Ctx, scan: Scan): Promise<void> {
  // Links the scan did not see again are gone from the content.
  const gone = await ctx.storage.links!.query({ where: { scan: { lt: scan.id } }, limit: 100 });
  if (gone.items.length) {
    await ctx.storage.links!.deleteMany(gone.items.map((i: { id: string }) => i.id));
    if (gone.hasMore) return;
  }
  const [ok, broken, unsure] = await Promise.all(["ok", "broken", "unsure"].map((state) => ctx.storage.links!.count({ scan: scan.id, state })));
  const last: Last = { finishedAt: Date.now(), ok: ok!, broken: broken!, unsure: unsure!, entries: scan.entries };
  await Promise.all([ctx.kv.set("last", last), ctx.kv.set("next", Date.now() + WEEK_MS), ctx.kv.delete("scan")]);
}

/** The admin page: figures of the last finished scan and the broken and not sure links. */
async function page(ctx: Ctx) {
  const [last, scan] = await Promise.all([ctx.kv.get<Last>("last"), ctx.kv.get<Scan>("scan")]);
  const list = async (state: string) => ((await ctx.storage.links!.query({ where: { state }, limit: LIST_MAX })).items as { id: string; data: LinkRow }[]).map((i) => i.data);
  const [broken, unsure] = await Promise.all([list("broken"), list("unsure")]);
  const rows = (items: LinkRow[]) => items.map((l) => ({ url: l.url, answer: l.status ? String(l.status) : l.error ?? "no answer", page: l.page }));
  const columns = [
    { key: "url", label: "Link" },
    { key: "answer", label: "Answer" },
    { key: "page", label: "Found on" },
  ];
  const out: unknown[] = [blocks.header("Broken links")];
  if (scan) out.push(blocks.context(`A check is running: ${scan.phase === "collect" ? `read ${scan.entries} entries so far` : "trying each link"}.`));
  if (last) {
    out.push(blocks.stats([
      { label: "Working links", value: String(last.ok) },
      { label: "Broken", value: String(last.broken) },
      { label: "Not sure", value: String(last.unsure) },
    ]));
    out.push(blocks.context(`Last check ${new Date(last.finishedAt).toISOString().slice(0, 16).replace("T", " ")} UTC, ${last.entries} entries.`));
  } else if (!scan) out.push(blocks.context("No check has finished yet. Press Check now, or wait for the first weekly run."));
  if (!scan) out.push(blocks.actions([elements.button("scan_now", "Check now")]));
  out.push(blocks.section("**To fix**"), blocks.table({ columns, rows: rows(broken), pageActionId: "broken", emptyText: "No broken links." }));
  out.push(blocks.section("**Not sure** (the other site blocks robots or is slow, open them yourself)"), blocks.table({ columns, rows: rows(unsure), pageActionId: "unsure", emptyText: "Nothing to check." }));
  return out;
}
