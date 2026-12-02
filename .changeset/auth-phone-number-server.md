---
"@neon/auth": minor
---

`createNeonAuth()` and `createAuthServer()` now expose the phone number methods: `signIn.phoneNumber()`, `phoneNumber.sendOtp()`, `phoneNumber.verify()`, `phoneNumber.requestPasswordReset()` and `phoneNumber.resetPassword()`. `signIn.phoneNumber()` and `phoneNumber.verify()` set the session cookies the same way as `signIn.email()`. The phone number plugin must be enabled on the Neon Auth project.
