## Three steps, no setup
1. In your EmDash admin, open **Registry** and search for `link-check`.
2. Press **Install** and approve the permissions.
3. Open **Broken links** in the menu and press **Check now**.

That's it. The first check starts within 10 minutes. A big site takes hours, and you can close the page meanwhile.

## Before you start
Your site must be able to run sandboxed plugins and scheduled tasks.

## Why it asks for these permissions
- **Read content and collections:** to find your links.
- **Network requests to any host:** your links can point anywhere, so no fixed list is possible.

## Fixing what it finds
Open the page shown under **Found on**, then:
- **The page moved:** swap in the new address.
- **It is gone:** remove the link or point to something similar.
- **It was your own page:** add a redirect, so old links work again.

The next check confirms the fix.

## No installing at all
Sites on [Hyphio](https://hyphio.com) with their own domain are checked every week automatically.
