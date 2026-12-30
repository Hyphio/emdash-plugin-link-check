// Link checking core: pure functions with no dependencies, so the same file runs in Hyphio's own scheduler and in this
// EmDash plugin. Nothing here touches a database or a framework: callers pass `fetch`.

/** A link's result. `ok` answers 2xx/3xx; `broken` is certain (404, 410, a host that does not exist); `unsure` may be a
 *  site that blocks bots or is down for a moment (401, 403, 429, 5xx, timeout): shown apart, never as broken. */
export type LinkState = "ok" | "broken" | "unsure";

export type LinkResult = { state: LinkState; status: number; error?: string };

/** One link found in a page. `kind` tells a clickable link from an image. */
export type FoundLink = { url: string; kind: "link" | "image" };

const MAX_URL = 2000;
const MAX_HTML = 1_000_000;
/** Characters one page's addresses may cost to resolve (each one costs its own length and the base's). A MAX_HTML page has
 *  at most 100,000 links (10 characters each), so with a base of up to 90 characters no page reaches it. */
const MAX_RESOLVE = 10_000_000;

const decodeEntities = (s: string) =>
  s
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(x[0-9a-f]+|\d+);?/gi, (_, n: string) => {
      const c = n[0] === "x" || n[0] === "X" ? parseInt(n.slice(1), 16) : Number(n);
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : "";
    })
    .trim();

/** Value of the first attribute `name` in one start tag's text (quoted or bare), or null. The attributes are read in order,
 *  so "href=" inside another one's value is not a match (SEC-676). Linear: one pass over the tag. */
function attr(tag: string, name: string): string | null {
  const re = /([^\s/>=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  re.lastIndex = /^<[^\s/>]*/.exec(tag)?.[0].length ?? 0;
  for (let m = re.exec(tag); m; m = re.exec(tag)) if (m[1]!.toLowerCase() === name) return m[2] ?? m[3] ?? m[4] ?? "";
  return null;
}

/** The end index of the tag that opens at `from` (the first ">" outside quotes), or -1. */
function tagEnd(html: string, from: number): number {
  let quote = "";
  for (let i = from; i < html.length; i++) {
    const c = html[i]!;
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") {
      // A quote opens a value only right after "=": data-x=it's is a plain character.
      let j = i - 1;
      while (j >= from && /\s/.test(html[j]!)) j--;
      if (html[j] === "=") quote = c;
    } else if (c === ">") return i;
  }
  return -1;
}

/** The start tags named in `names`, in page order, read as a browser does: what sits in a comment, a script or style, or
 *  another tag's attribute is not a tag (SEC-675: removed links and code were checked). Linear: each search starts where
 *  the last one ended, and one that finds no end takes the rest of the page. */
function* startTags(html: string, names: ReadonlySet<string>): Generator<{ name: string; tag: string }> {
  const open = /<!--|<\/?([a-z][^\s/>]*)/gi;
  for (let m = open.exec(html); m; m = open.exec(html)) {
    if (!m[1]) {
      // From the "--" of "<!--": "<!-->" is a whole comment.
      const close = /--!?>/g;
      close.lastIndex = m.index + 2;
      if (!close.exec(html)) return;
      open.lastIndex = close.lastIndex;
      continue;
    }
    const end = tagEnd(html, m.index);
    if (end < 0) return;
    open.lastIndex = end + 1;
    if (m[0][1] === "/") continue;
    const name = m[1].toLowerCase();
    if (names.has(name)) yield { name, tag: html.slice(m.index, end + 1) };
    if (name === "script" || name === "style") {
      const close = name === "script" ? /<\/script(?=[\s/>])/gi : /<\/style(?=[\s/>])/gi;
      close.lastIndex = end + 1;
      const c = close.exec(html);
      if (!c) return;
      open.lastIndex = c.index;
    }
  }
}

const BASE_TAG = new Set(["base"]);
const LINK_TAGS = new Set(["a", "img"]);

/** Hosts that never belong to a public page: checked before any request goes out (an owner can write any URL). */
export function isPublicHost(host: string): boolean {
  // SEC-586: every trailing dot (URL parsing keeps "localhost.." as is), or ".local.." passed the suffix rules below.
  // SEC-758: length first (253 and the root dot) and no /\.+$/: on "a.....b" it was quadratic, 1.4 s for one page's links.
  if (host.length > 254) return false;
  let end = host.length;
  while (end > 0 && host[end - 1] === ".") end--;
  const h = host.slice(0, end).toLowerCase();
  if (!h.includes(".") || h.length > 253) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(":") || h.startsWith("[")) return false; // IP literals
  // Wildcard DNS (127.0.0.1.nip.io, x.10.0.0.1.sslip.io, 127-0-0-1.traefik.me): an address inside the name resolves
  // to that address, often a private one (SEC-404).
  if (/(^|\.)\d+\.\d+\.\d+\.\d+\./.test(h)) return false;
  if (/(^|\.)(nip\.io|sslip\.io|xip\.io|traefik\.me|localtest\.me|lvh\.me|localhost\.direct|vcap\.me)$/.test(h)) return false;
  if (/\.(local|localhost|localdomain|internal|lan|home|corp|intranet|svc|test|invalid|example|arpa)$/.test(h)) return false;
  if (h === "localhost") return false;
  return /^[a-z0-9.-]+$/.test(h) || /^[^\s/]+$/.test(h);
}

/** Whether a URL may be requested: http(s), no credentials, the default port, a public host. */
export function isCheckable(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (u.username || u.password) return false;
    if (u.port && u.port !== "80" && u.port !== "443") return false;
    return isPublicHost(u.hostname);
  } catch {
    return false;
  }
}

/** Links and images of one page, absolute, without fragments, once each, in page order. `base` is the page's own URL
 *  (a `<base href>` in the page is honoured). Links to other schemes (mailto, tel, javascript, data) are skipped. */
export function extractLinks(html: string, base: string, max = 500): FoundLink[] {
  const text = html.length > MAX_HTML ? html.slice(0, MAX_HTML) : html;
  let root: URL;
  try {
    root = new URL(base);
  } catch {
    return [];
  }
  // The first <base> with an href counts for the whole page.
  let baseHref: string | null = null;
  if (/<base\b/i.test(text)) for (const { tag } of startTags(text, BASE_TAG)) if ((baseHref = attr(tag, "href"))) break;
  if (baseHref) {
    try {
      root = new URL(decodeEntities(baseHref), root);
    } catch {
      /* keep the page URL */
    }
  }
  // SEC-715: a long base was copied into every relative link's address (500 KB x 500 links ran out of memory). Past
  // MAX_URL, relative links are left out (their real address is too long to check); absolute ones are still read.
  const from = root.href.length > MAX_URL ? undefined : root;
  const seen = new Set<string>();
  // SEC-759: a value is resolved once. 99,000 times the same link against a 1,900-character base took 0.9 s. What follows
  // "#" is dropped below, so "b#1" and "b#2" are one value ("b" is another: "b #1" keeps its space, "b " does not).
  const tried = new Set<string>();
  const baseCost = from?.href.length ?? 0;
  let cost = 0;
  const out: FoundLink[] = [];
  for (const { name, tag } of startTags(text, LINK_TAGS)) {
    if (out.length >= max) break;
    const isImage = name === "img";
    const raw = attr(tag, isImage ? "src" : "href");
    if (!raw) continue;
    const value = decodeEntities(raw);
    if (!value || value.startsWith("#") || value.length > MAX_URL) continue;
    if (/^(mailto|tel|sms|javascript|data|blob|about):/i.test(value)) continue;
    const hash = value.indexOf("#");
    const once = hash < 0 ? value : value.slice(0, hash + 1);
    if (tried.has(once)) continue;
    tried.add(once);
    // Different spellings of one address ("./b", "././b") still cost a resolve each.
    if ((cost += baseCost + value.length) > MAX_RESOLVE) break;
    let url: URL;
    try {
      url = new URL(value, from);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    url.hash = "";
    const key = url.href;
    if (key.length > MAX_URL || seen.has(key)) continue;
    seen.add(key);
    out.push({ url: key, kind: isImage ? "image" : "link" });
  }
  return out;
}

/** `<loc>` entries of a sitemap, and whether it is a sitemap index (its entries are sitemaps, not pages). */
export function parseSitemap(xml: string): { index: boolean; urls: string[] } {
  const text = xml.slice(0, 5_000_000);
  const index = /<sitemapindex\b/i.test(text);
  const urls: string[] = [];
  // SEC: indexOf, not /<loc>\s*([^<\s][^<]*?)\s*<\/loc>/: its lazy value and trailing \s* backtracked over a long blank
  // run with no "</loc>", quadratic (40 KB of spaces took 0.5 s, the 5 MB cap far more). Same entries: the text from
  // <loc> to the next "<", kept when that "<" opens </loc> and the text is not blank.
  const open = /<loc>/gi;
  for (let m = open.exec(text); m; m = open.exec(text)) {
    const from = m.index + m[0].length;
    const lt = text.indexOf("<", from);
    if (lt < 0) break;
    if (text.slice(lt, lt + 6).toLowerCase() !== "</loc>") continue;
    const value = text.slice(from, lt).trim();
    if (value) urls.push(decodeEntities(value));
    open.lastIndex = lt + 6;
  }
  return { index, urls };
}

/** A status code or a failure into a state. A network failure (no host, refused, reset) counts as `unsure` here: the
 *  caller marks it broken only after it failed in two scans in a row. */
export function classify(status: number | null): LinkState {
  if (status === null) return "unsure";
  // 416: the file is there, it just has no byte to hand out.
  if ((status >= 200 && status < 400) || status === 416) return "ok";
  if (status === 404 || status === 410) return "broken";
  return "unsure";
}

export type CheckOptions = {
  /** Request timeout in ms. */
  timeoutMs?: number;
  /** A browser's user agent: some sites answer a bot's with 403. */
  userAgent?: string;
  fetch?: typeof fetch;
};

const BROWSER_UA = "Mozilla/5.0 (compatible; HyphioLinkCheck/1.0; +https://hyphio.com/docs/)";

const MAX_HOPS = 5;

/** One link: HEAD first, then GET when a server refuses HEAD (403, 405, 501) or answers it with an error. Redirects are
 *  followed by hand, up to MAX_HOPS, each hop checked with isCheckable first (SEC-404: a public link redirecting to a
 *  private address is never requested there). The body is never used. */
export async function checkLink(url: string, options: CheckOptions = {}): Promise<LinkResult> {
  if (!isCheckable(url)) return { state: "unsure", status: 0, error: "not-checkable" };
  const f = options.fetch ?? fetch;
  const timeout = options.timeoutMs ?? 8000;
  const headers = { "user-agent": options.userAgent ?? BROWSER_UA, accept: "*/*" };
  const attempt = async (method: "HEAD" | "GET"): Promise<number | "not-checkable" | "too-many-redirects" | "odd-status"> => {
    let at = url;
    // One clock for the whole redirect chain: per hop, a slow chain of MAX_HOPS could hold a run for minutes.
    const signal = AbortSignal.timeout(timeout);
    for (let hop = 0; ; hop++) {
      // GET asks for one byte: the sandbox's bridge reads the whole body (8 MB cap) and a bigger file threw.
      let res: Response;
      try {
        res = await f(at, { method, headers: method === "GET" ? { ...headers, range: "bytes=0-0" } : headers, redirect: "manual", signal });
      } catch (e) {
        // The server answered with a status no Response can hold (LinkedIn's 999 to robots): EmDash's sandbox wrapper throws
        // on it. As "network" the second scan called a working link broken (settle).
        if (e instanceof Error && (e.name === "RangeError" || /range (of )?200 to 599/i.test(e.message))) return "odd-status";
        throw e;
      }
      // The body is not needed: dropping it frees the connection.
      void res.body?.cancel().catch(() => {});
      const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (!location) return res.status;
      // SEC-871: a loop, or a chain past the cap, never reached a page: a browser gives up too, so it is not "working".
      if (hop >= MAX_HOPS) return "too-many-redirects";
      let next: string;
      try {
        next = new URL(location, at).href;
      } catch {
        return res.status;
      }
      if (!isCheckable(next)) return "not-checkable";
      at = next;
    }
  };
  try {
    let status = await attempt("HEAD");
    if (status === "odd-status" || (typeof status === "number" && status >= 400)) status = await attempt("GET");
    if (typeof status === "string") return { state: "unsure", status: 0, error: status };
    return { state: classify(status), status };
  } catch (e) {
    if (e instanceof Error && e.name === "TimeoutError") return { state: "unsure", status: 0, error: "timeout" };
    // EmDash refuses a name that resolves to a private address: we cannot check it, which is not "broken".
    if (e instanceof Error && /non-public IP address/i.test(e.message)) return { state: "unsure", status: 0, error: "not-checkable" };
    // SEC-677: the server answered, with a whole file over the sandbox bridge's body limit (HEAD refused, Range ignored).
    // As "network" the second scan called a working download broken (settle).
    const tooLarge = e instanceof Error && /exceeds (the|its) (\d+ )?byte limit/i.test(e.message);
    return { state: "unsure", status: 0, error: tooLarge ? "too-large" : "network" };
  }
}

/** The next state of a link after a new result. A link `unsure` twice in a row from a network failure (`previousError`)
 *  becomes broken
 *  (a host that does not exist stays unreachable), a 403/429/5xx never does, whatever the count. */
export function settle(previous: LinkState | null, result: LinkResult, previousError?: string | null): LinkState {
  if (result.state !== "unsure") return result.state;
  if (result.error === "network" && (previous === "broken" || (previous === "unsure" && previousError === "network"))) return "broken";
  return "unsure";
}
