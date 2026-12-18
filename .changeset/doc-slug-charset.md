---
"@neon/tools": patch
---

`docs.get` (`get_doc`) throws `NeonClientError` without a request when the slug doesn't start with a letter or digit or contains anything other than letters, digits, `/`, `-`, `_` and `.`, such as a percent escape, `?`, `#` or whitespace. Such a slug used to change the requested URL, so the tool threw a plain `Error` on neon.com's 400 or 403, or returned a different page.
