---
"@neon/effect": minor
"@neon/sdk": major
"@neon/tools": major
"neon": major
---

Use the native Loki API for branch log queries and label discovery. The SDK's paginated `logs.query`, `logs.fields`, `logs.fieldValues`, and raw management log operations are removed; `logs.loki.queryRange` returns a bounded Loki envelope with no cursor. In the CLI, pass LogQL as a positional argument to `neon logs query` and use `logs labels` and `logs label-values`. Agent tools expose `query_range_logs_loki`, `labels_logs_loki`, and `label_values_logs_loki` instead of the management log tools. The intended hosted MCP mapping changes from `query_loki_logs` to `query_range_logs_loki`; the hosted server updates separately. Responses preserve negotiated metadata and warnings; a limit-sized result may be incomplete. Native time bounds and Go durations replace management query options. The Effect adapter follows the SDK removal of the paginated query.
