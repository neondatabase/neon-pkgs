import { createHash } from "node:crypto";

// The published spec lags current log semantics; patch documentation without changing the downloaded snapshot.
const descriptions = [
	{
		path: [
			"paths",
			"/projects/{project_id}/branches/{branch_id}/logs/query",
			"post",
		],
		expectedUpstreamHash:
			"6d87a1c33fe33653b500343681a409d256e7466444b76013c503583c631a5c69",
		description:
			'Returns logs emitted by services running on the specified branch,\nordered by timestamp according to `sort_order`.\n\nAll supported filters are combined with `AND`: a record is returned only\nwhen it matches every supported filter. This endpoint currently rejects\n`minimum_severity`; use `severity_text` to match the exact severity text.\n\nSupply `logql` instead of the structured filters to run a raw LogQL\nexpression. Combining it with any structured filter is rejected rather\nthan silently ignored; `limit`, `sort_order`, and the time window still\napply, because those bound the query rather than form part of the\nexpression.\n\n`source=neon_auth` returns a 404 `telemetry_not_enabled` response when\nNeon Auth logs are not enabled for this project.\n\n`source=ai_gateway` returns a 404 `telemetry_not_enabled` response when\nAI Gateway logs are not enabled for this project.\n\nGive the window either as `since` — a duration ending at `end_time`, or\nat the current time when `end_time` is omitted — or as an explicit\n`start_time`. Supplying both is rejected.\n\nA response can exceed the requested `limit` to keep a timestamp group\nwhole, up to a maximum of 2,000 records. When `next_cursor` is present,\npass it back as `cursor` to fetch the next page, repeating the time range\nand every filter unchanged. A truncated response can have no\n`next_cursor` when a timestamp group exceeds 2,000 records or a read\nbudget. That cursor sequence then cannot resume the remaining group or\nlater records. A smaller page or time window cannot split records at\nthe same timestamp.\n\nIf no time range is supplied, the query covers the previous hour. The\nmaximum supported time range is seven days. `end_time` is exclusive.\n\nUse this operation when you want API v2\'s JSON `logs` records: it accepts\nstructured filters or a `logql` expression and provides `next_cursor`\nwhen page continuation is safe. For example, a structured request body\ncan be `{"since":"15m","service_name":"postgres","limit":100}`.\n\nIf your client expects Loki\'s `streams` envelope, use the Console\ntelemetry route\n`GET /telemetry/v1/projects/{project_id}/branches/{branch_id}/loki/api/v1/query_range`\nwith a supported LogQL `query`, for example\n`{service_name="postgres"} |= "ERROR"`, and a time window such as\n`since=15m`. A row-capped result can include a `warnings` entry. This\nroute has no cursor field; the two surfaces have different request and\nresponse contracts.\n\n**Note**: This endpoint is currently in Private Beta.\n',
	},
	{
		path: [
			"paths",
			"/projects/{project_id}/branches/{branch_id}/logs/fields",
			"get",
		],
		expectedUpstreamHash:
			"e9b2d654d0823cabce792b075014904e45221ba361771416835507b0ac03c8bc",
		description:
			"Lists Loki's advertised low-cardinality labels (`service_name`, `severity_text`, `scope_name`, and `entity_type`) in `fields`.\n\nThese names are available for value lookup; the array does not list every stored log attribute. For Loki's `status`/`data` response shape, use the telemetry route\n`GET /telemetry/v1/projects/{project_id}/branches/{branch_id}/loki/api/v1/label/{name}/values`.\nThe API v2 field-values route returns `values` and `is_truncated`; Loki\nreturns `data` and may include `warnings` when results are capped. Neither\nroute has cursor pagination. API v2 returns `unknown_field` for an\nunadvertised name; Loki returns an empty `data` list for an unsupported\nlabel name.\n\n**Note**: This endpoint is currently in Private Beta.\n",
	},
	{
		path: ["components", "schemas", "ProjectBranchLogSeverity"],
		expectedUpstreamHash:
			"5867be16a73be416d3f28779a19ae53b800e28863c8c2957471cf7378ef5254d",
		description:
			"The API currently rejects the `minimum_severity` filter. Use\n`severity_text` to match exact severity text.\n",
	},
	{
		path: [
			"components",
			"schemas",
			"ProjectBranchLogsQueryRequest",
			"properties",
			"logql",
		],
		expectedUpstreamHash:
			"b8419fc2808a18ab465665c3b65528d0f90167fdc5206cfac530e31611510c38",
		description:
			'Escape hatch for selections the structured filters cannot express: a\nraw LogQL expression, evaluated against this branch\'s log stream.\n\nSupported forms include one stream selector with `=`, `!=`, `=~`,\nand `!~` matchers, followed by optional line filters using `|=`,\n`!=`, `|~`, and `!~`, and string metadata filters in the form\n`| label op "value"` using `=`, `!=`, `=~`, and `!~`. Matcher and filter values\nmust be quoted strings. Repeated filter stages are AND-ed. For example,\n`{service_name="postgres"} |= "ERROR"` selects matching log lines\ncontaining `ERROR`. Parser stages such as `| json` and `| logfmt`,\naggregations, formatting stages such as `label_format`, `unwrap`, binary\nexpressions, and multiple stream selectors are not supported. Unsupported\nexpressions return `invalid_logql`.\n\nSupplying this alongside any structured filter is rejected with\n`conflicting_filters`. `limit`, `sort_order`, and the time window\nstill apply. The supported query-language subset may evolve;\nprefer structured filters where they suffice.\n',
	},
];

// Apply once to freshly parsed upstream input. Rejecting already-patched text
// also requires review when upstream adopts an override verbatim.
export const patchLogDescriptions = (spec) => {
	for (const { path, expectedUpstreamHash, description } of descriptions) {
		let target = spec;
		for (const key of path) {
			target = target?.[key];
		}
		if (!target || typeof target.description !== "string") {
			throw new Error(
				"Missing OpenAPI log description: " + path.join("/"),
			);
		}
		const actualHash = createHash("sha256")
			.update(target.description)
			.digest("hex");
		if (actualHash !== expectedUpstreamHash) {
			throw new Error(
				"Upstream OpenAPI log description changed: " +
					path.join("/") +
					"; review or remove this override",
			);
		}
		target.description = description;
	}
};
