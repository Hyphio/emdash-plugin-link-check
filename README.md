# Broken link checker for EmDash

Finds broken links in your published EmDash content, including images linked by address, and lists them in the admin, so you can fix them before readers and search engines hit them.

Made by [Hyphio](https://hyphio.com), EmDash publishing on Cloudflare. Hyphio runs the same checking engine every week on its customers' sites: [how it works](https://hyphio.com/docs/link-check/).

## What it does

- Reads every published entry of every visible collection, in small slices, and collects the links and images in them (Portable Text link marks, HTML and Markdown).
- Asks each address once from your site (a `HEAD` request, then `GET` when the other site refuses `HEAD`) and keeps the verdict.
- Shows three figures in **Broken links** in the admin: working, broken and not sure, with the page each link was found on.
- Speaks the admin's language: English or Vietnamese (other languages see English; the menu label stays English).
- Runs by itself once a week. **Check now** queues a scan that starts within 10 minutes; a big site takes hours.

## What the verdicts mean

| Verdict | Meaning |
|---|---|
| Working | The address opens (any answer from 200 to 399, redirects followed) |
| Broken | The page answers 404 or 410, or the address could not be reached now and in the check before |
| Not sure | The other site refused (401, 403, 429, or a code of its own such as 999), failed (5xx) or was too slow, or it is a private or local address, which is never asked. Never called broken, because many sites block robots that a browser opens fine |

## Install

Open the **Registry** section of your EmDash admin and search for `link-check`. It is not published on npm.

## Permissions

| Capability | Why |
|---|---|
| `content:read`, `schema:read` | To read published entries and list your collections |
| `network:request:unrestricted` | To ask each address your content links to. The hosts are whatever you link to, so no fixed list can exist. IP addresses, local host names, known wildcard-DNS names, odd ports and credentials in a URL are refused before any request. EmDash also resolves each name and refuses one that points to a private address |

The plugin writes nothing to your content. Its results live in its own storage.

## Limits

- It sees links stored in your content, not links a theme or script builds at render time, and nothing behind a sign-in.
- A sandboxed plugin may make about 30 requests a run, so a big site is checked in many small slices. 1,000 links spread over many websites take about a day; links to your own site are checked up to about 2,000 a day. Never a burst.
- At most three links per other website in a run, so a page full of links to one website does not hit it hard. Links to your own site can fill a run.
- The admin page lists the first 50 broken and the first 50 not sure links. Fix some and the next scan shows more.
- A check keeps at most 5,000 links.
- Ignoring a link is not in this version.

## Develop

```sh
npm install
npm test          # node --test --experimental-strip-types tests/*.test.ts src/*.test.ts
npm run build     # emdash-plugin build
```

`src/core.ts` has no dependencies and is the part Hyphio also runs in its own scheduler. MIT licence.
