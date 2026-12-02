---
"@neon/sdk": minor
---

Refresh the vendored Neon OpenAPI spec. `revealCredential` types its 403 error, returned with code `AIGW_CREDENTIAL_NEON_MANAGED` when Neon manages the credential's AI Gateway policy (`rotateCredential` documents the same refusal). `OperationAction` adds `epc_endpoint_intent`, and the Neon Auth webhook and `disable_sign_up` fields have fuller descriptions.
