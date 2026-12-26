---
"@neon/auth": patch
---

Fix redirects from auth links that go through your app, such as email verification and password reset links under `/api/auth`. The browser now goes to the `callbackURL` and keeps the session cookie, instead of showing the wrong page or a 404.
