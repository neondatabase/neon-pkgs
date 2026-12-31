import { describe, expect, it } from "vitest";

import type { NeonConfigView } from "./config_format.js";
import {
	CONFIG_INIT_SERVICES,
	renderNeonConfig,
	renderNeonConfigFromView,
} from "./config_template.js";

describe("renderNeonConfig", () => {
	it("renders the starter policy when nothing is selected", () => {
		expect(
			renderNeonConfig([]),
		).toBe(`import { defineConfig } from "@neon/config/v1";

export default defineConfig({
  // Declare your Neon services here
  auth: false,
  // Branch policy: per-branch tuning
  branch: (branch) => {
    if (branch.isDefault) {
      // Default branch: no overrides, uses project defaults
      return {};
    }
    if (!branch.exists) {
      // New non-default branches: auto-expire
      // Run \`neon checkout <name>\` to create a new branch with these settings
      return { ttl: "7d" };
    }
    // Existing branch: no changes
    return {};
  },
});
`);
	});

	it("renders every service, with the bucket's default visibility spelled out", () => {
		expect(
			renderNeonConfig(CONFIG_INIT_SERVICES),
		).toBe(`import { defineConfig } from "@neon/config/v1";

export default defineConfig({
  // Declare your Neon services here
  preview: {
    realtime: true,
  },
  auth: true,
  dataApi: true,
  search: true,
  aiGateway: true,
  functions: {
    hello: { name: "Hello World", source: "./hello.ts" },
  },
  buckets: {
    // "private" is the default; use "public_read" for anonymous reads
    uploads: { access: "private" },
  },
  // Branch policy: per-branch tuning
  branch: (branch) => {
    if (branch.isDefault) {
      // Default branch: no overrides, uses project defaults
      return {};
    }
    if (!branch.exists) {
      // New non-default branches: auto-expire
      // Run \`neon checkout <name>\` to create a new branch with these settings
      return { ttl: "7d" };
    }
    // Existing branch: no changes
    return {};
  },
});
`);
	});

	it("omits GA service keys when only auth is selected", () => {
		const rendered = renderNeonConfig(["auth"]);
		expect(rendered).toContain("auth: true,");
		expect(rendered).not.toContain("dataApi");
		expect(rendered).not.toContain("preview");
	});

	it("declares Realtime when it is selected as a service", () => {
		expect(renderNeonConfig(["realtime"])).toContain(
			"  preview: {\n    realtime: true,\n  },",
		);
		expect(renderNeonConfig([])).not.toContain("realtime:");
	});

	it("declares data-api with auth, because the default provider requires it", () => {
		const rendered = renderNeonConfig(["data-api"]);
		expect(rendered).toContain("auth: true,");
		expect(rendered).toContain("dataApi: true,");
		expect(rendered).not.toContain("preview");
		expect(rendered).not.toContain("aiGateway");
		expect(rendered).not.toContain("functions");
		expect(rendered).not.toContain("buckets");
	});

	it("declares an external data-api without auth, with the wiring the branch reports", () => {
		const rendered = renderNeonConfig(["data-api"], {
			dataApi: {
				kind: "external",
				jwksUrl: "https://idp.example.com/.well-known/jwks.json",
				providerName: "Clerk",
				jwtAudience: "my-api",
			},
		});
		expect(rendered).toContain("auth: false,");
		expect(rendered).not.toContain("dataApi: true");
		expect(rendered).toContain(`  dataApi: {
    authProvider: "external",
    jwksUrl: "https://idp.example.com/.well-known/jwks.json",
    providerName: "Clerk",
    jwtAudience: "my-api",
  },
`);
	});

	it("keeps auth when it is selected alongside an external data-api", () => {
		const rendered = renderNeonConfig(["auth", "data-api"], {
			dataApi: { kind: "external" },
		});
		expect(rendered).toContain("auth: true,");
		expect(rendered).toContain('authProvider: "external",');
	});

	it("points at the project's JWKS when the external wiring is unknown", () => {
		const rendered = renderNeonConfig(["data-api"], {
			dataApi: { kind: "external" },
		});
		expect(rendered).toContain("auth: false,");
		expect(rendered).toContain('authProvider: "external",');
		expect(rendered).not.toContain("jwksUrl:");
		expect(rendered).toContain(
			"// The JWKS URL is registered on the project",
		);
	});

	it("renders the Neon Auth data-api identically with and without the choice", () => {
		expect(
			renderNeonConfig(["data-api"], { dataApi: { kind: "neon" } }),
		).toBe(renderNeonConfig(["data-api"]));
	});

	it("emits only the selected GA service keys", () => {
		const rendered = renderNeonConfig(["object-storage"]);
		expect(rendered).toContain("auth: false,");
		expect(rendered).not.toContain("preview");
		expect(rendered).toContain("buckets: {");
		expect(rendered).toContain('uploads: { access: "private" },');
		expect(rendered).not.toContain("aiGateway");
		expect(rendered).not.toContain("functions");
	});
});

describe("renderNeonConfigFromView", () => {
	it("renders a branch's live state as a policy", () => {
		const view: NeonConfigView = {
			auth: true,
			dataApi: true,
			preview: {
				buckets: { uploads: { access: "public_read" } },
				functions: { resize: { name: "Resize Image" } },
				credentials: [{ id: "credfake0000", scopes: ["storage:read"] }],
			},
			branch: {
				parent: "main",
				protected: true,
				postgres: {
					computeSettings: {
						autoscalingLimitMaxCu: 4,
						suspendTimeout: "5m",
					},
				},
			},
		};

		const { source, seeded } = renderNeonConfigFromView(view, "preview");

		expect(seeded).toBe(true);
		expect(source).toBe(`import { defineConfig } from "@neon/config/v1";

// Seeded by \`neon config init --from-branch\` from preview.
// The AI Gateway is not readable from a branch (always available, credential-gated), so add
// \`aiGateway: true\` if the policy should declare it.
// preview is protected on Neon. Not declared here: a policy \`protected\` would
// apply to every branch this policy is applied to.
export default defineConfig({
  auth: true,
  dataApi: true,
  buckets: {
    uploads: { access: "public_read" },
  },
  // preview has 1 deployed function.
  // Declaring one needs the local source path, which the branch does not know:
  // functions: {
  //   resize: { name: "Resize Image", source: "./resize.ts" },
  // },
  branch: () => ({
    parent: "main",
    postgres: {
      computeSettings: {
        autoscalingLimitMaxCu: 4,
        suspendTimeout: "5m",
      },
    },
  }),
});
`);
		// Issued credentials are live state, not policy — they must never be emitted.
		expect(source).not.toContain("credfake0000");
	});

	it("declares the branch's Realtime and its allowed origins", () => {
		const { source, seeded } = renderNeonConfigFromView(
			{
				preview: {
					realtime: { allowedOrigins: ["https://app.example.com"] },
				},
			},
			"main",
		);

		expect(seeded).toBe(true);
		expect(source).toContain(`export default defineConfig({
  preview: {
    realtime: {
      allowedOrigins: ["https://app.example.com"],
    },
  },
});
`);
		expect(
			renderNeonConfigFromView({ preview: { realtime: true } }, "main")
				.source,
		).toContain(`export default defineConfig({
  preview: {
    realtime: true,
  },
});
`);
	});

	it("seeds search: true after the Data API", () => {
		const { source, seeded } = renderNeonConfigFromView(
			{ auth: true, dataApi: true, search: true },
			"main",
		);
		expect(seeded).toBe(true);
		expect(source).toContain(`export default defineConfig({
  auth: true,
  dataApi: true,
  search: true,
});
`);
	});

	it("falls back to the starter policy for a branch with nothing to seed", () => {
		const { source, seeded } = renderNeonConfigFromView({}, "main");

		expect(seeded).toBe(false);
		expect(source).toBe(renderNeonConfig([]));
	});

	it("quotes a bucket name that isn't a valid identifier", () => {
		const { source } = renderNeonConfigFromView(
			{
				preview: {
					buckets: {
						"smoke-uploads": { access: "private" },
						assets: { access: "private" },
					},
				},
			},
			"main",
		);

		// A bare `smoke-uploads:` key is a subtraction, i.e. a syntax error.
		expect(source).toContain('"smoke-uploads": { access: "private" },');
		expect(source).toContain('assets: { access: "private" },');
	});

	it("omits the branch closure when the branch carries no tuning", () => {
		const { source } = renderNeonConfigFromView({ auth: true }, "main");

		expect(source).toContain("  auth: true,\n});");
		expect(source).not.toContain("branch:");
		expect(source).not.toContain("protected");
	});
});
