---
"@neon/tools": patch
---

`docs.get` (`get_doc`) also accepts a page's path (`/docs/guides/prisma`) or URL on neon.com or neon.tech, including the `url` of a `docs.search` hit, and ignores surrounding whitespace, a trailing `/`, a `#fragment`, and a `?query`. A slug that is not letters, digits, `.`, `_`, and `-` separated by `/`, a URL on another host, or a path neon.com's firewall denies now throws `NeonClientError` with a message naming the accepted forms, instead of a plain `Error`. `slug` is capped at 500 characters.
