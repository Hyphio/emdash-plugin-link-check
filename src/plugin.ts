// Broken link checker for EmDash (sandboxed plugin). A scan has two phases, both done in small slices because a sandboxed
// plugin may make only about 30 requests per run:
//   collect: read the published entries of each collection a page at a time and store the links they hold;
//   check:   ask each stored address once (HEAD, then GET when HEAD is refused) and keep the verdict.
// A scan starts when the admin presses "Check now" or a week after the last one. State lives in plugin KV (`scan`, `last`,
// `next`, `requested`) and the `links` storage collection (see emdash-plugin.jsonc).
import type { PluginContext, SandboxedPlugin } from "emdash/plugin";
import { checkLink, settle, type LinkResult, type LinkState } from "./core.ts";
import { idOf, linksInData } from "./content.ts";
import { strings, type Strings } from "./i18n.ts";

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
const PAGE_SIZE = 18;
/** A sandboxed run may make about 30 calls, counting every ctx.kv, content, storage and request call. Reading a page of
 *  entries costs up to PAGE_SIZE + 3 of them, so one run reads one page; a check run spends what is left on requests. */
const CALLS_PER_RUN = 30;
/** kv.get of the scan, the query, putMany and kv.set of a check run. */
const FETCHES_PER_RUN = CALLS_PER_RUN - 5;
const CHECKS_PER_RUN = 14;
const PARALLEL_LINKS = 5;
/** Links one run reads and stores: a run gets 50 ms of CPU, and 18 entries of 200 links took over 100 (SEC-674). */
const LINKS_PER_RUN = 250;
/** PERF-1072: LINKS_PER_RUN does not bound the text parsed: 18 long HTML entries of 200 KB took 54 ms of the run's 50,
 *  and a run that dies starts the same page again. Past this many characters the next run goes on. */
const CHARS_PER_RUN = 1_000_000;
/** SEC-873: stored links a scan, as Hyphio's own scheduler keeps (LINKS_PER_SITE): a site stuffed with links grew the
 *  plugin's storage without end, and its check took weeks. */
const LINKS_PER_SCAN = 5_000;
/** The sandbox's request bridge drops the abort signal, so a hanging host is cut off here. */
const LINK_DEADLINE_MS = 10_000;
const PER_HOST_PER_RUN = 3;
// The site's own host takes a whole run: most links on a site are its own (3 a run was 432 a day, a week for 3,000).
const LIST_MAX = 50;
/** A scan that saved no progress for this long is dropped, so "Check now" comes back (SEC-673). Not the scan's age: a big
 *  site's scan takes days and still moves. */
const STALLED_MS = 3 * 86_400_000;

/** `at`: when a run last saved progress. `item` and `skip`: the entry of the page the last run stopped in and how many of its
 *  links are stored. */
type Scan = { id: number; at?: number; phase: "collect" | "check"; failing?: string; collections: string[]; ci: number; cursor?: string; item?: string; skip?: number; entries: number; links?: number; capped?: boolean };
type LinkRow = { url: string; kind: string; page: string; also?: string[]; more?: boolean; state: "pending" | "was-broken" | "was-unsure" | LinkState; prev: LinkState | null; status: number; error?: string; checkedAt: number; scan: number };
type Last = { finishedAt: number; ok: number; broken: number; unsure: number; entries: number; capped?: boolean };

const plugin: SandboxedPlugin = {
  hooks: {
    "plugin:activate": async (_event, ctx) => {
      await ctx.cron?.schedule(TASK, { schedule: SCHEDULE });
    },
    "plugin:deactivate": async (_event, ctx) => {
      await ctx.cron?.cancel(TASK);
    },
    // A hook gets 5 s by default; one link alone may take 10 s, and a cut-off run is logged as failed.
    cron: {
      timeout: 30_000,
      handler: async (event, ctx) => {
        if (event.name !== TASK) return;
        await tick(ctx);
      },
    },
  },
  routes: {
    admin: {
      handler: async (routeCtx, ctx) => {
        const input = routeCtx.input as { type?: string; action_id?: string } | undefined;
        const t = strings(routeCtx.ui?.locale);
        let toast: { message: string; type: "success" } | undefined;
        if (input?.type === "block_action" && input.action_id === "scan_now") {
          const scan = await ctx.kv.get<Scan>("scan");
          if (!scan) {
            await ctx.kv.set("requested", Date.now());
            toast = { message: t.queued, type: "success" };
          }
        }
        return { blocks: await page(ctx, t), ...(toast && { toast }) };
      },
    },
  },
};
export default plugin;

type Ctx = PluginContext;

async function tick(ctx: Ctx): Promise<void> {
  let scan = await ctx.kv.get<Scan>("scan");
  if (scan && !scan.at) {
    // A scan started by an older version: its clock starts now.
    scan = { ...scan, at: Date.now() };
    await ctx.kv.set("scan", scan);
  } else if (scan && Date.now() - scan.at! > STALLED_MS) {
    // OBS-660: a scan that fails on every tick was dropped and restarted without a trace.
    ctx.log.warn("link check: scan stalled, starting over", { phase: scan.phase, collection: scan.collections[scan.ci], entries: scan.entries });
    await ctx.kv.delete("scan");
    // OBS-814: the request was deleted when this scan began, so without this the restart waited for the weekly date.
    await ctx.kv.set("requested", Date.now());
    scan = null;
  }
  if (!scan) {
    const [requested, next] = await Promise.all([ctx.kv.get<number>("requested"), ctx.kv.get<number>("next")]);
    if (!requested && next && Date.now() < next) return;
    const collections = (await ctx.schema!.listCollections()).filter((c) => !c.hidden).map((c) => c.slug);
    scan = { id: Date.now(), at: Date.now(), phase: "collect", collections, ci: 0, entries: 0 };
    // Saved before the first read: a read that fails would otherwise drop the request without a trace.
    await ctx.kv.set("scan", scan);
    await ctx.kv.delete("requested");
  }
  if (scan.phase === "collect") {
    const { failing: _, ...clean } = scan;
    try {
      scan = await collect(ctx, clean);
    } catch (e) {
      await ctx.kv.set("scan", { ...scan, failing: scan.collections[scan.ci] });
      throw e;
    }
  } else if (scan.phase === "check") {
    await check(ctx, scan);
    return;
  }
  await ctx.kv.set("scan", { ...scan, at: Date.now() });
}

/** Adds another page to a link's "Found on" (three at most, then `more`). False when the row does not change. */
function addPage(row: LinkRow, page: string): boolean {
  if (row.more || page === row.page || row.also?.includes(page)) return false;
  if ((row.also?.length ?? 0) >= 2) row.more = true;
  else row.also = [...(row.also ?? []), page];
  return true;
}

/** Reads one page of entries and stores its links, at most LINKS_PER_RUN: the next run goes on in the same page.
 *  Moves to `check` after the last collection. */
async function collect(ctx: Ctx, scan: Scan): Promise<Scan> {
  const slug = scan.collections[scan.ci];
  if (slug === undefined) return { ...scan, phase: "check" };
  const nextCollection: Scan = { ...scan, ci: scan.ci + 1, cursor: undefined, item: undefined, skip: undefined, phase: scan.ci + 1 >= scan.collections.length ? "check" : "collect" };
  let result: Awaited<ReturnType<NonNullable<Ctx["content"]>["list"]>>;
  try {
    result = await ctx.content!.list(slug, { limit: PAGE_SIZE, cursor: scan.cursor, where: { status: "published" } });
  } catch (e) {
    // SEC-673: a collection removed during the scan failed here on every tick for good. Any other failure is tried again.
    if ((await ctx.schema!.listCollections()).some((c) => c.slug === slug)) throw e;
    return nextCollection;
  }
  const found = new Map<string, LinkRow>();
  // An entry that is gone since the last run: the page is read from its start again, storing a link twice changes nothing.
  const start = scan.item === undefined ? 0 : Math.max(0, result.items.findIndex((i) => i.id === scan.item));
  let skip = result.items[start]?.id === scan.item ? (scan.skip ?? 0) : 0;
  let room = LINKS_PER_RUN;
  let stop: { item: string; skip: number } | null = null;
  let done = 0;
  let chars = 0;
  for (const item of result.items.slice(start)) {
    if (stop) break;
    chars += JSON.stringify(item.data).length;
    // The first entry is always read, however long it is.
    if (room <= 0 || (chars > CHARS_PER_RUN && done > 0)) {
      stop = { item: item.id, skip: 0 };
      break;
    }
    // A relative link is read from the entry's own page, as a browser does; only an entry with links needs its address.
    let all = linksInData(item.data, ctx.site.url);
    const url = all.length ? await ctx.content!.getPublicUrl?.(slug, item.id).catch(() => null) : null;
    if (url && URL.canParse(url, ctx.site.url)) all = linksInData(item.data, new URL(url, ctx.site.url).href);
    const part = all.slice(skip, skip + room);
    room -= part.length;
    if (skip + part.length < all.length) stop = { item: item.id, skip: skip + part.length };
    else done++;
    skip = 0;
    // UX-1637: a private or local address is listed too (checkLink says "Not sure: private address" without asking it),
    // so a dead link to the old dev or staging site is not left out of the report.
    const links = part;
    if (!links.length) continue;
    const page = url ?? `${slug}/${item.slug ?? item.id}`;
    for (const l of links) {
      const row = found.get(l.url);
      if (row) addPage(row, page);
      else found.set(l.url, { url: l.url, kind: l.kind, page, state: "pending", prev: null, status: 0, checkedAt: 0, scan: scan.id });
    }
  }
  const ids = new Map<string, string>();
  for (const url of found.keys()) ids.set(await idOf(url), url);
  const old = ids.size ? await ctx.storage.links!.getMany([...ids.keys()]) : new Map();
  const rows = new Map<string, LinkRow>();
  /** Rows of this scan that only gained a page: counted against LINKS_PER_SCAN already. */
  const again = new Map<string, LinkRow>();
  for (const [id, url] of ids) {
    const row = found.get(url)!;
    const before = old.get(id) as LinkRow | undefined;
    // COST-548: already stored by this scan (a link many entries share): written again only for a page it did not list.
    if (before?.scan === scan.id) {
      const merged = { ...before };
      if ([row.page, ...(row.also ?? [])].map((p) => addPage(merged, p)).includes(true)) again.set(id, merged);
      continue;
    }
    // "Found on" follows the content: the pages of this scan, not the first ones ever.
    if ((scan.links ?? 0) + rows.size >= LINKS_PER_SCAN) {
      scan = { ...scan, capped: true };
      continue;
    }
    // UX-1276: a link listed as broken or not sure stays listed until this scan checks it again.
    const prev = before?.state === "pending" ? before.prev : before ? (before.state.replace("was-", "") as LinkState) : null;
    rows.set(id, before ? { ...before, scan: scan.id, state: prev === "broken" || prev === "unsure" ? `was-${prev}` : "pending", prev, page: row.page, also: row.also, more: row.more } : row);
  }
  if (rows.size || again.size) await ctx.storage.links!.putMany([...rows, ...again].map(([id, data]) => ({ id, data })));
  const entries = scan.entries + done;
  scan = { ...scan, links: (scan.links ?? 0) + rows.size };
  if (scan.capped) return { ...scan, entries, phase: "check" };
  if (stop) return { ...scan, ...stop, entries };
  return result.hasMore ? { ...scan, entries, cursor: result.cursor, item: undefined, skip: undefined } : { ...nextCollection, entries };
}

/** Checks up to CHECKS_PER_RUN pending links. Returns true when the scan ended. */
async function check(ctx: Ctx, scan: Scan): Promise<boolean> {
  const pending = await ctx.storage.links!.query({ where: { scan: scan.id, state: { in: ["pending", "was-broken", "was-unsure"] } }, limit: 100 });
  if (!pending.items.length) {
    await finish(ctx, scan);
    return true;
  }
  const perHost = new Map<string, number>();
  // The site with and without `www.` is one website: links to the other spelling are the site's own too.
  const bare = (h: string) => h.replace(/^www\./, "");
  const ownHost = URL.canParse(ctx.site.url) ? bare(new URL(ctx.site.url).host) : "";
  const todo: { id: string; data: LinkRow }[] = [];
  for (const it of pending.items as { id: string; data: LinkRow }[]) {
    const host = new URL(it.data.url).host;
    if (bare(host) !== ownHost && (perHost.get(host) ?? 0) >= PER_HOST_PER_RUN) continue;
    perHost.set(host, (perHost.get(host) ?? 0) + 1);
    todo.push(it);
    if (todo.length >= CHECKS_PER_RUN) break;
  }
  let fetches = 0;
  const run = async (it: { id: string; data: LinkRow }) => {
    // A link whose redirect or GET would pass the run's call limit stays pending for the next run.
    let starved = false;
    const fetchVia = ((url: string, init?: RequestInit) => {
      if (fetches >= FETCHES_PER_RUN) {
        starved = true;
        return Promise.reject(new Error("out of calls"));
      }
      fetches++;
      return ctx.http!.fetch(url, init);
    }) as typeof fetch;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<LinkResult>((resolve) => (timer = setTimeout(() => resolve({ state: "unsure", status: 0, error: "timeout" }), LINK_DEADLINE_MS)));
    const r = await Promise.race([checkLink(it.data.url, { fetch: fetchVia, timeoutMs: 6000 }), deadline]);
    clearTimeout(timer);
    if (starved) return null;
    return { id: it.id, data: { ...it.data, state: settle(it.data.prev, r, it.data.error), status: r.status, error: r.error, checkedAt: Date.now() } as LinkRow };
  };
  const started = Date.now();
  // The first link runs alone, so it always has the calls it needs: started all together, links with several
  // redirects each took one or two of them, none finished, and every run after tried the same ones again.
  const first = await run(todo[0]);
  // PERF-1143: PARALLEL_LINKS at a time. A Worker has 6 open connections, and all 13 started together spent their
  // 10 s deadline queued behind hanging hosts, so healthy links were saved as "timeout".
  const results = [first];
  const rest = todo.slice(1);
  await Promise.all(Array.from({ length: PARALLEL_LINKS }, async () => {
    // The sandbox ends a run at 30 s and nothing is saved then: stop taking links while the last ones can still
    // finish (10 s each). The rest stay pending for the next run.
    for (let it = rest.shift(); it && Date.now() - started < 17_000; it = rest.shift()) results.push(await run(it));
  }));
  const done = results.filter((r) => r !== null);
  if (done.length) await ctx.storage.links!.putMany(done);
  await ctx.kv.set("scan", { ...scan, at: Date.now() });
  return false;
}

async function finish(ctx: Ctx, scan: Scan): Promise<void> {
  // Links the scan did not see again are gone from the content.
  // PERF-721: up to 10 batches of 100 a run (2 calls a batch, 30 allowed), the rest next run.
  for (let batch = 1; ; batch++) {
    const gone = await ctx.storage.links!.query({ where: { scan: { lt: scan.id } }, limit: 100 });
    if (gone.items.length) await ctx.storage.links!.deleteMany(gone.items.map((i: { id: string }) => i.id));
    if (!gone.hasMore) break;
    if (batch === 10) return;
  }
  const [ok, broken, unsure] = await Promise.all(["ok", "broken", "unsure"].map((state) => ctx.storage.links!.count({ scan: scan.id, state })));
  const last: Last = { finishedAt: Date.now(), ok: ok!, broken: broken!, unsure: unsure!, entries: scan.entries, capped: scan.capped };
  await Promise.all([ctx.kv.set("last", last), ctx.kv.set("next", Date.now() + WEEK_MS), ctx.kv.delete("scan")]);
}

/** The admin page: figures of the last finished scan and the broken and not sure links. */
async function page(ctx: Ctx, t: Strings) {
  const [last, scan, requested] = await Promise.all([ctx.kv.get<Last>("last"), ctx.kv.get<Scan>("scan"), ctx.kv.get<number>("requested")]);
  const list = (state: string) => ctx.storage.links!.query({ where: { state: { in: [state, `was-${state}`] } }, limit: LIST_MAX });
  const [broken, unsure] = await Promise.all([list("broken"), list("unsure")]);
  const rows = (found: { items: unknown[] }) => (found.items as { data: LinkRow }[]).map(({ data: l }) => ({ url: l.url, answer: l.status ? t.status(l.status) : (t.answers[l.error ?? ""] ?? t.noAnswer), page: [l.page, ...(l.also ?? [])].join(", ") + (l.more ? ", …" : "") }));
  const columns = [
    { key: "url", label: t.link },
    { key: "answer", label: t.answer },
    { key: "page", label: t.foundOn },
  ];
  const out: unknown[] = [blocks.header(t.title)];
  // UX-1574: a failed read names the section as the admin shows it, not by its internal name.
  const failing = scan?.failing && (await ctx.schema!.listCollections().catch(() => [])).find((c) => c.slug === scan.failing)?.label;
  if (scan) out.push(blocks.context(scan.failing ? t.readFailing(failing || scan.failing) : scan.phase === "collect" ? t.reading(scan.entries) : t.trying));
  if (last) {
    out.push(blocks.stats([
      { label: t.working, value: String(last.ok) },
      { label: t.broken, value: String(last.broken) },
      { label: t.unsure, value: String(last.unsure) },
    ]));
    out.push(blocks.context(t.lastCheck(new Date(last.finishedAt), last.entries)));
    if (last.capped) out.push(blocks.context(t.scanCap(LINKS_PER_SCAN)));
  } else if (!scan && !requested) out.push(blocks.context(t.noCheckYet));
  if (!scan) out.push(requested ? blocks.context(t.queuedNote) : blocks.actions([elements.button("scan_now", t.checkNow)]));
  out.push(blocks.section(t.toFix), blocks.table({ columns, rows: rows(broken), pageActionId: "broken", emptyText: scan ? t.comingBack : last ? t.noBroken : t.notChecked }));
  out.push(blocks.section(t.unsureNote), blocks.table({ columns, rows: rows(unsure), pageActionId: "unsure", emptyText: scan ? t.comingBack : last ? t.nothingToCheck : t.notChecked }));
  // Also while the first check still runs: 50 rows read as the whole list.
  if (broken.hasMore || unsure.hasMore) out.push(blocks.context(t.listCap(LIST_MAX)));
  return out;
}
