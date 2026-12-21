import { describe, expect, it } from "vitest";
import { createNeonClient } from "../client.js";

function captureDeployForm() {
	const forms: FormData[] = [];
	const neon = createNeonClient({
		apiKey: "test",
		retries: 0,
		fetch: async (input) => {
			if (!(input instanceof Request)) {
				throw new Error("expected a Request");
			}
			forms.push(await input.formData());
			return new Response(
				JSON.stringify({
					deployment: {
						id: 2,
						status: "pending",
						memory_mib: 2048,
						runtime: "nodejs24",
						created_at: "2026-01-01T00:00:00Z",
					},
				}),
				{
					status: 200,
					headers: { "content-type": "application/json" },
				},
			);
		},
	});
	return { neon, forms };
}

const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
const params = { projectId: "p-1", branchId: "br-1", slug: "api" };

describe("functions.deploy", () => {
	it("sends a File with an empty name as a file part", async () => {
		const { neon, forms } = captureDeployForm();

		const { error } = await neon.functions.deploy({
			...params,
			zip: new File([zipBytes], "", { type: "application/zip" }),
		});

		expect(error).toBeUndefined();
		const zip = forms[0]?.get("zip");
		if (!(zip instanceof File)) {
			throw new Error(`zip part arrived as ${typeof zip}, not a file`);
		}
		expect(zip.name).toBe("bundle.zip");
		expect(zip.type).toBe("application/zip");
		expect(new Uint8Array(await zip.arrayBuffer())).toEqual(zipBytes);
	});

	it("keeps the name of a named File", async () => {
		const { neon, forms } = captureDeployForm();

		await neon.functions.deploy({
			...params,
			zip: new File([zipBytes], "app.zip", { type: "application/zip" }),
			runtime: "nodejs24",
		});

		const zip = forms[0]?.get("zip");
		expect(zip instanceof File && zip.name).toBe("app.zip");
		expect(forms[0]?.get("runtime")).toBe("nodejs24");
	});
});

describe("functions invocation_url", () => {
	const apiFunction = {
		id: "fn-1",
		slug: "api",
		name: "api",
		invocation_url: "https://br-main-api.example.test/",
		created_at: "2026-01-01T00:00:00Z",
	};
	const neon = createNeonClient({
		apiKey: "test",
		retries: 0,
		fetch: async (input) => {
			if (!(input instanceof Request)) {
				throw new Error("expected a Request");
			}
			const body = new URL(input.url).pathname.endsWith("/functions")
				? { functions: [apiFunction] }
				: { function: apiFunction };
			return new Response(JSON.stringify(body), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		},
	});

	it("drops the trailing slash so routes can be appended", async () => {
		const got = await neon.functions.get(params);
		const updated = await neon.functions.update({ ...params, name: "api" });
		const listed = await neon.functions
			.list({ projectId: params.projectId, branchId: params.branchId })
			.all();

		expect(got.data?.invocation_url).toBe(
			"https://br-main-api.example.test",
		);
		expect(updated.data?.invocation_url).toBe(
			"https://br-main-api.example.test",
		);
		expect(listed.data?.map((fn) => fn.invocation_url)).toEqual([
			"https://br-main-api.example.test",
		]);
	});
});
