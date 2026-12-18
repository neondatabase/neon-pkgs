import { createHash } from "node:crypto";

// The spec describes an unsupported log filter and role fields absent from the request schemas.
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
		path: ["components", "schemas", "ProjectBranchLogSeverity"],
		expectedUpstreamHash:
			"5867be16a73be416d3f28779a19ae53b800e28863c8c2957471cf7378ef5254d",
		description:
			"The API currently rejects the `minimum_severity` filter. Use\n`severity_text` to match exact severity text.\n",
	},
	{
		path: ["components", "schemas", "RoleCreateRequest", "properties", "role"],
		expectedUpstreamHash:
			"6835f75baca3317403bf1feedf75e6f5e71563f7e4adb0305e2bdb2d2e885c1a",
		description: "Properties of the role to create.",
	},
	{
		path: ["components", "schemas", "RoleUpdateRequest", "properties", "role"],
		expectedUpstreamHash:
			"0f257a1ea0f2a9ab5ce677765eda2bd983bf452f4ebde9cc5ff6f8649a738e17",
		description: "Authentication type for the role.",
	},
];

// Apply once to freshly parsed upstream input. Rejecting already-patched text
// also requires review when upstream adopts an override verbatim.
export const patchOpenApi = (spec) => {
	// Both generators ignore minProperties. A closed role update with only
	// one allowed property must include it to satisfy minProperties: 1.
	const role = spec.components?.schemas?.RoleUpdateRequest?.properties?.role;
	if (
		role?.minProperties === 1 &&
		role.additionalProperties === false &&
		Object.keys(role.properties).length === 1
	) {
		role.required = Object.keys(role.properties);
	}

	for (const { path, expectedUpstreamHash, description } of descriptions) {
		let target = spec;
		for (const key of path) {
			target = target?.[key];
		}
		if (!target || typeof target.description !== "string") {
			throw new Error(
				"Missing OpenAPI description: " + path.join("/"),
			);
		}
		const actualHash = createHash("sha256")
			.update(target.description)
			.digest("hex");
		if (actualHash !== expectedUpstreamHash) {
			throw new Error(
				"Upstream OpenAPI description changed: " +
					path.join("/") +
					"; review or remove this override",
			);
		}
		target.description = description;
	}
};
