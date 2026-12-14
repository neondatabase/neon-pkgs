import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const specPath = process.argv[2] ?? fileURLToPath(new URL("../spec/neon-openapi.json", import.meta.url));
const spec = JSON.parse(readFileSync(specPath, "utf8"));
for (const path of [
	"/projects/{project_id}/branches/{branch_id}/logs/query",
	"/projects/{project_id}/branches/{branch_id}/logs/fields",
	"/projects/{project_id}/branches/{branch_id}/logs/fields/{field_name}/values",
]) {
	delete spec.paths[path];
}
const retiredComponents = {
	schemas: [
		"ProjectBranchLogSource",
		"ProjectBranchLogSeverity",
		"ProjectBranchLogDuration",
		"ProjectBranchLogsNotAvailable",
		"ProjectBranchLogsInvalidQuery",
		"ProjectBranchLogsQueryRequest",
		"ProjectBranchLogRecord",
		"ProjectBranchLogsQueryResponse",
		"ProjectBranchLogFieldsResponse",
		"ProjectBranchLogFieldValuesResponse",
	],
	responses: ["ProjectBranchLogsCapacity"],
};
for (const [group, names] of Object.entries(retiredComponents)) {
	for (const name of names) delete spec.components?.[group]?.[name];
}
const retainedSpec = JSON.stringify(spec);
for (const [group, names] of Object.entries(retiredComponents)) {
	for (const name of names) {
		if (retainedSpec.includes(JSON.stringify(`#/components/${group}/${name}`))) {
			throw new Error(`Retired component ${group}/${name} is still referenced.`);
		}
	}
}
// Keep upstream's four-space ASCII JSON style so unrelated changes remain visible.
const output = JSON.stringify(spec, null, 4).replace(/[\u007f-\uffff]/g, (char) =>
	`\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
);
writeFileSync(specPath, output);
