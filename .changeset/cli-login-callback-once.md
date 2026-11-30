---
"neon": patch
---

Browser sign-in exchanges the authorization code once, even when the browser requests the sign-in callback more than once. Before, the repeated exchange crashed the CLI, and the authorization server could revoke the session the CLI had just saved. A sign-in the authorization server rejects, including a denied consent, now fails the command with the OAuth error instead of crashing.
