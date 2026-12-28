---
"@neon/realtime-drizzle": minor
---

Reject directly selected Drizzle bigint columns in number mode before sealing,
with guidance to use bigint mode and a matching client parser. Realtime does not
execute Drizzle result decoders. Document that boundary, the unsupported numeric
conversion in Drizzle's count()/countDistinct(), and supported bigint and SQL
integer-cast alternatives, including TanStack collection keys. Expression
decoders remain the application's responsibility and are not comprehensively
validated.

This narrows the accepted query contract: directly selected number-mode bigint
columns now fail even if an application has supplied a custom int8 number parser.
