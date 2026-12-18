---
"@neon/tools": patch
---

`docs.get` (`get_doc`) rejects a slug with a percent escape, `?`, `#`, whitespace, or any character other than letters, digits, `/`, `-`, `_` and `.` as the caller's mistake, before requesting the page. It used to send the request, get a 400 or 403 from neon.com, and fail as a server error.
