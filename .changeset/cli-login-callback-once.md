---
"neon": patch
---

Browser sign-in no longer crashes when the browser requests the sign-in callback more than once. A sign-in the authorization server rejects, including a denied consent, now fails with the OAuth error.
