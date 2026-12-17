---
"@neon/tools": patch
---

`docs.get` (`get_doc`) also accepts a page's path (`/docs/guides/prisma`) or URL on neon.com or neon.tech, including the `url` of a `docs.search` hit, and ignores surrounding whitespace, a trailing `/`, a `#fragment`, and a `?query`. Any other slug, a URL on another host, or a path neon.com's firewall denies throws `NeonClientError` naming the accepted forms before it can fail as a server error, and `slug` is capped at 500 characters.
