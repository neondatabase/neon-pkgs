---
"@neon/tools": patch
---

`docs.get` (`get_doc`) rejects a slug that doesn't start with a letter or digit or that contains anything other than letters, digits, `/`, `-`, `_` and `.` (a percent escape, `?`, `#`, whitespace) as the caller's mistake, before requesting the page. Such a slug used to change the requested URL, so the tool either failed as a server error on neon.com's 400 or 403 or returned a different page.
