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

/** Attribute value of `name` in one tag's text (quoted or bare), or null. Linear: one pass over the tag. */
function attr(tag: string, name: string): string | null {
  const re = new RegExp(`[\\s"'/]${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = re.exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3] ?? "") : null;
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

/** Hosts that never belong to a public page: checked before any request goes out (an owner can write any URL). */
export function isPublicHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (!h.includes(".") || h.length > 253) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(":") || h.startsWith("[")) return false; // IP literals
  // Wildcard DNS (127.0.0.1.nip.io, x.10.0.0.1.sslip.io, 127-0-0-1.traefik.me): an address inside the name resolves
  // to that address, often a private one (SEC-404).
  if (/(^|\.)\d+\.\d+\.\d+\.\d+\./.test(h)) return false;
  if (/(^|\.)(nip\.io|sslip\.io|xip\.io|traefik\.me|localtest\.me|lvh\.me)$/.test(h)) return false;
  if (/\.(local|localhost|internal|lan|home|corp|intranet|test|invalid|example)$/.test(h)) return false;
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
  const baseTag = /<base\b[^>]*>/i.exec(text);
  const baseHref = baseTag ? attr(baseTag[0], "href") : null;
  if (baseHref) {
    try {
      root = new URL(decodeEntities(baseHref), root);
    } catch {
      /* keep the page URL */
    }
  }
  const seen = new Set<string>();
  const out: FoundLink[] = [];
  const open = /<(a|img)\b/gi;
  for (let m = open.exec(text); m && out.length < max; m = open.exec(text)) {
    const end = tagEnd(text, m.index);
    if (end < 0) continue;
    const tag = text.slice(m.index, end + 1);
    open.lastIndex = end + 1;
    const isImage = m[1]!.toLowerCase() === "img";
    const raw = attr(tag, isImage ? "src" : "href");
    if (!raw) continue;
    const value = decodeEntities(raw);
    if (!value || value.startsWith("#") || value.length > MAX_URL) continue;
    if (/^(mailto|tel|sms|javascript|data|blob|about):/i.test(value)) continue;
    let url: URL;
    try {
      url = new URL(value, root);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    url.hash = "";
    const key = url.href;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ url: key, kind: isImage ? "image" : "link" });
  }
  return out;
}

/** `<loc>` entries of a sitemap, and whether it is a sitemap index (its entries are sitemaps, not pages). */
export function parseSitemap(xml: string): { index: boolean; urls: string[] } {
  const index = /<sitemapindex\b/i.test(xml);
  const urls: string[] = [];
  const re = /<loc>\s*([^<\s][^<]*?)\s*<\/loc>/gi;
  for (let m = re.exec(xml.slice(0, 5_000_000)); m; m = re.exec(xml)) urls.push(decodeEntities(m[1]!));
  return { index, urls };
}

/** A status code or a failure into a state. A network failure (no host, refused, reset) counts as `unsure` here: the
 *  caller marks it broken only after it failed in two scans in a row. */
export function classify(status: number | null): LinkState {
  if (status === null) return "unsure";
  if (status >= 200 && status < 400) return "ok";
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
 *  private address is never requested there). The body is never read. */
export async function checkLink(url: string, options: CheckOptions = {}): Promise<LinkResult> {
  if (!isCheckable(url)) return { state: "unsure", status: 0, error: "not-checkable" };
  const f = options.fetch ?? fetch;
  const timeout = options.timeoutMs ?? 8000;
  const headers = { "user-agent": options.userAgent ?? BROWSER_UA, accept: "*/*" };
  const attempt = async (method: "HEAD" | "GET"): Promise<number | "not-checkable"> => {
    let at = url;
    for (let hop = 0; ; hop++) {
      const res = await f(at, { method, headers, redirect: "manual", signal: AbortSignal.timeout(timeout) });
      // The body is not needed: dropping it frees the connection.
      void res.body?.cancel().catch(() => {});
      const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (!location || hop >= MAX_HOPS) return res.status;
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
    if (status !== "not-checkable" && status >= 400) status = await attempt("GET");
    if (status === "not-checkable") return { state: "unsure", status: 0, error: "not-checkable" };
    return { state: classify(status), status };
  } catch (e) {
    const message = e instanceof Error ? e.name : "error";
    return { state: "unsure", status: 0, error: message === "TimeoutError" ? "timeout" : "network" };
  }
}

/** The next state of a link after a new result. A link `unsure` twice in a row from a network failure becomes broken
 *  (a host that does not exist stays unreachable), a 403/429/5xx never does, whatever the count. */
export function settle(previous: LinkState | null, result: LinkResult): LinkState {
  if (result.state !== "unsure") return result.state;
  if (result.error === "network" && previous === "unsure") return "broken";
  return "unsure";
}
