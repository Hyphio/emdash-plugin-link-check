// Links inside a content entry. EmDash stores rich text as JSON (Portable Text) and other fields as plain values, and a
// plugin cannot know every collection's shape, so this walks any value instead of reading named fields:
//   - a string under a key like `href`, `url` or `src` that is an http(s) address is a link;
//   - any other string holding HTML (`<a href=...>`) or Markdown (`[text](https://...)`) is searched for links.
import { extractLinks, type FoundLink } from "./core.ts";

const LINK_KEYS = new Set(["href", "url", "src", "link", "canonical", "website"]);
const MAX_NODES = 20_000;
// SEC: the link text stops at a "[" too: with [^\]]* every "[" of a run re-read the run to its "]", so a field of
// 100,000 "[" before one "](" took 3.4 s, past the plugin's CPU limit, and the scan restarted on that page every run.
// Same addresses found (only the last "[" before a "]" could lead to a different match, and it leads to the same one).
const MARKDOWN_LINK = /!?\[[^[\]]*\]\(\s*(<?)(?=https?:\/\/)/g;

/** Where the address that starts at `from` ends. Parentheses that pair up belong to it (SEC-672: ".../Mercury_(planet)"
 *  was cut at its first ")"); with one left open it ends at the first ")". Linear: it never reads past the next "](". */
function markdownUrlEnd(text: string, from: number, angle: boolean): number {
  let depth = 0;
  let firstClose = -1;
  let i = from;
  for (; i < text.length; i++) {
    const c = text[i]!;
    if (c === ">") return angle || firstClose < 0 || depth === 0 ? i : firstClose;
    if (c === "(") {
      if (text[i - 1] === "]") break;
      depth++;
    } else if (c === ")") {
      if (depth === 0 && !angle) return i;
      if (firstClose < 0) firstClose = i;
      depth--;
    } else if (/\s/.test(c)) break;
  }
  return firstClose >= 0 && (angle || depth > 0) ? firstClose : i;
}

/** Every link and image address in an entry's `data`, absolute, once each. Relative addresses are read against `base`. */
export function linksInData(data: unknown, base: string): FoundLink[] {
  const seen = new Map<string, FoundLink>();
  const add = (raw: string, kind: "link" | "image") => {
    let url: URL;
    try {
      url = new URL(raw, base);
    } catch {
      return;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    url.hash = "";
    if (!seen.has(url.href)) seen.set(url.href, { url: url.href, kind });
  };
  let nodes = 0;
  const walk = (value: unknown, key: string | null): void => {
    if (++nodes > MAX_NODES || value === null || value === undefined) return;
    if (typeof value === "string") {
      if (key && LINK_KEYS.has(key) && /^(https?:\/\/|\/(?!\/))/.test(value.trim())) {
        add(value.trim(), key === "src" ? "image" : "link");
      } else if (/<(?:a|img)[\s/]/i.test(value)) {
        for (const l of extractLinks(value, base)) seen.set(l.url, seen.get(l.url) ?? l);
      }
      if (value.includes("](")) {
        for (const m of value.matchAll(MARKDOWN_LINK)) {
          const from = m.index + m[0].length;
          add(value.slice(from, markdownUrlEnd(value, from, m[1] === "<")), "link");
        }
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const v of value) walk(v, key);
      return;
    }
    if (typeof value === "object") for (const [k, v] of Object.entries(value as Record<string, unknown>)) walk(v, k);
  };
  walk(data, null);
  return [...seen.values()];
}

/** A short, stable id for a storage row from an address (SHA-256, first 16 hex characters). */
export async function idOf(url: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(url));
  return Array.from(new Uint8Array(digest).slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}
