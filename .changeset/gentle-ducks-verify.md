---
"@neon/auth": minor
---

Add typed two-factor enrollment and challenge APIs to browser and server clients, including `isTwoFactorChallengeError` for reading the available `twoFactorMethods` without a cast.

`TOKEN_REFRESHED` is no longer emitted when the session's user changes without a sign-out.
