import { defineConfig } from "@neon/config/v1";

// Describes each image uploaded under images/ with a model from the AI Gateway.
export default defineConfig({
	aiGateway: true,
	functions: {
		describe: { name: "Describe uploads", source: "./describe.ts" },
	},
	buckets: {
		uploads: { access: "private" },
	},
	triggers: {
		"describe-uploads": {
			type: "storage_object_created",
			function: "describe",
			bucket: "uploads",
			prefix: "images/",
			functionPath: "/object",
		},
	},
});
