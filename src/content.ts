// Links inside a content entry. EmDash stores rich text as JSON (Portable Text) and other fields as plain values, and a
// plugin cannot know every collection's shape, so this walks any value instead of reading named fields:
//   - a string under a key like `href`, `url` or `src` that is an http(s) address is a link;
//   - any other string holding HTML (`<a href=...>`) or Markdown (`[text](https://...)`) is searched for links.
import { extractLinks, type FoundLink } from "./core.ts";

const LINK_KEYS = new Set(["href", "url", "src", "link", "canonical", "website"]);
const MAX_NODES = 20_000;
const MARKDOWN_LINK = /!?\[[^\]]*\]\(\s*<?(https?:\/\/[^\s)>]+)/g;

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
      } else if (value.includes("<a") || value.includes("<img")) {
        for (const l of extractLinks(value, base)) seen.set(l.url, seen.get(l.url) ?? l);
      }
      if (value.includes("](")) for (const m of value.matchAll(MARKDOWN_LINK)) add(m[1]!, "link");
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
