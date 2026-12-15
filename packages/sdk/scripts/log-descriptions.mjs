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
			"13802c754312aa0fb37ea059814b0116588be97d279f917567b16406d4aec9f6",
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
			"3f265a9fb24f0c39d244efc266c33cbfc9b01e10e493dfb9be3e4762660af2ef",
		description:
			"The `fields` array currently lists Loki's advertised low-cardinality labels: `service_name`, `severity_text`, `scope_name`, and `entity_type`.\n\nThese names are available for value lookup; the array does not list every stored log attribute. For Loki's `status`/`data` response shape, use the telemetry route\n`GET /telemetry/v1/projects/{project_id}/branches/{branch_id}/loki/api/v1/label/{name}/values`.\nThe API v2 field-values route returns `values` and `is_truncated`; Loki\nreturns `data` and may include `warnings` when results are capped. Neither\nroute has cursor pagination. API v2 returns `unknown_field` for an\nunadvertised name; Loki returns an empty `data` list for an unsupported\nlabel name.\n\n**Note**: This endpoint is currently in Private Beta.\n",
	},
	{
		path: [
			"paths",
			"/projects/{project_id}/branches/{branch_id}/logs/fields",
			"get",
			"responses",
			"200",
		],
		expectedUpstreamHash:
			"1f7cdb155ea47d37d310c6473a0ac1fd094a5280273e33b9e627ff08bec9b302",
		description: "Log field names available for value discovery",
	},
	{
		path: [
			"paths",
			"/projects/{project_id}/branches/{branch_id}/logs/fields/{field_name}/values",
			"parameters",
			"field_name",
		],
		expectedUpstreamHash:
			"5578d1acd297250f9eca40803490c23f0074fb5e0b3f4bf41576654c60824adb",
		description:
			"The log field whose distinct values should be returned. Must be one of\nthe names returned by the log fields endpoint.\n",
	},
	{
		path: [
			"paths",
			"/projects/{project_id}/branches/{branch_id}/logs/fields/{field_name}/values",
			"get",
		],
		expectedUpstreamHash:
			"fd5d16d587929adf93be4465dbf36e2aa3361c28ed6620df5095d70c0747eb38",
		description:
			"Lists the distinct values observed for a low-cardinality stream label\nin the requested time range. Read the `fields` array from the log fields\nendpoint to discover names available for lookup. An unadvertised name is\nrejected with `unknown_field`; an advertised label with no values in the\nrequested window returns an empty list.\n\nGive the window either as `since` or as an explicit `start_time`;\nsupplying both is rejected. If neither is given, the previous six hours\nare used. The maximum supported time range is seven days.\n\n**Note**: This endpoint is currently in Private Beta.\n",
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
			"ProjectBranchLogsInvalidQuery",
			"properties",
			"reason",
		],
		expectedUpstreamHash:
			"71994bcb7b2caca62a264e0a9701e619fe62f2c171c20c044a04bae6d7a08588",
		description:
			"Machine-readable reason shared by the query and field-values endpoints.\n`invalid_cursor`, `invalid_logql`, `conflicting_filters`, and\n`response_too_large` apply only to the query endpoint.\n- `time_range_too_large`: the requested window spans more than seven days.\n- `invalid_time_range`: `end_time` is not after `start_time`.\n- `conflicting_time_range`: both `since` and `start_time` were supplied.\n- `invalid_cursor`: the supplied `cursor` is malformed, expired, or was issued for a\n  different query.\n- `unknown_field`: the requested `field_name` is not one of the names the log fields\n  endpoint returns.\n- `invalid_logql`: the effective log query is malformed, uses an unsupported\n  construct, or exceeds 16,384 bytes after structured filters are compiled,\n  values are quoted, and source exclusions are applied. The size limit applies\n  to both raw `logql` and structured requests, including `body_contains`.\n- `conflicting_filters`: `logql` was supplied alongside one or more structured\n  filters. Use one or the other.\n- `response_too_large`: the first read used to construct the requested page\n  exceeds a read budget. This applies to every page request, including a\n  request with `cursor`. See the query response limits below.\n",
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
	{
		path: [
			"components",
			"schemas",
			"ProjectBranchLogFieldsResponse",
			"properties",
			"fields",
		],
		expectedUpstreamHash:
			"03b4947aa226381bec2e1f8c6efa5333b43e0ffe19faba67216bf68045367ca1",
		description:
			"The low-cardinality stream-label names currently returned for value\ndiscovery include `service_name`, `severity_text`, `scope_name`, and\n`entity_type`. Read this array to discover names available for value\nlookup; it does not enumerate every stored log attribute.\n",
	},
];

// Apply once to freshly parsed upstream input. Rejecting already-patched text
// also requires review when upstream adopts an override verbatim.
export const patchLogDescriptions = (spec) => {
	for (const { path, expectedUpstreamHash, description } of descriptions) {
		let target = spec;
		for (const key of path) {
			target = Array.isArray(target)
				? target.find((parameter) => parameter.name === key)
				: target?.[key];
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
