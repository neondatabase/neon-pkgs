import { patchLogDescriptions } from "./log-descriptions.mjs";

export function patchOpenApi(spec) {
	patchLogDescriptions(spec);

	const { RoleCreateRequest, RoleUpdateRequest } = spec.components.schemas;
	const create = RoleCreateRequest.properties.role;
	const update = RoleUpdateRequest.properties.role;
	for (const role of [create, update]) {
		// The role descriptions mention fields the request schemas don't expose.
		if (
			role.description?.includes("membership_roles") &&
			!("membership_roles" in role.properties)
		) {
			role.description =
				role === create
					? "Properties of the role to create."
					: "Properties of the role to update.";
		}
	}

	// Hey API ignores minProperties. A closed object that needs as many
	// properties as it permits requires every one of them.
	const fields = Object.keys(update.properties);
	if (
		update.additionalProperties === false &&
		update.minProperties === fields.length
	) {
		update.required = fields;
	}
}
