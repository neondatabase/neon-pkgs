---
"@neon/auth": minor
---

Add typed two-factor enrollment and challenge APIs to browser and server clients, including `isTwoFactorChallengeError` for reading the available `twoFactorMethods` without a cast.

When the session's user changes without a sign-out, `SIGNED_IN` is emitted for the new user instead of `TOKEN_REFRESHED`, and the previous user's cached session is dropped. Completing a challenged sign-in with `verifyTotp`, `verifyOtp` or `verifyBackupCode` emits `SIGNED_IN` once the session is fetched; a verify by the already signed-in user does not.
