import {
	closeSync,
	ftruncateSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect } from "vitest";
import YAML from "yaml";
import { test } from "../test_utils/fixtures";

// A temp dir for the `object get` download target so the test never writes into
// the repo. Removed after the suite runs.
const TEST_TMP = mkdtempSync(join(tmpdir(), "neonctl-bucket-"));
afterAll(() => {
	rmSync(TEST_TMP, { recursive: true, force: true });
});

// The presigned-PUT capture sink (mocks/single_org/_upload_sink/PUT.js) writes
// the received body + headers to the file named by this env var, which it reads
// in the (parent) mock-server process. Cleared after each test.
afterEach(() => {
	delete process.env.NEONCTL_TEST_UPLOAD_SINK;
	delete process.env.NEONCTL_TEST_PRESIGN_SINK;
	delete process.env.NEONCTL_TEST_UPLOAD_FAIL_STATUS;
});

const SCOPE = [
	"--project-id",
	"test-project-123456",
	"--branch",
	"main",
] as const;

describe("bucket", () => {
	test("create with default access level", async ({ testCliCommand }) => {
		await testCliCommand(["bucket", "create", "my-bucket", ...SCOPE], {
			mockDir: "single_org",
			stderr: 'Bucket "my-bucket" (private) created on branch br-main-branch-123456',
		});
	});

	test("create with public_read access level", async ({ testCliCommand }) => {
		await testCliCommand(
			[
				"bucket",
				"create",
				"my-bucket",
				"--access-level",
				"public_read",
				...SCOPE,
			],
			{
				mockDir: "single_org",
				stderr: 'Bucket "my-bucket" (public_read) created on branch br-main-branch-123456',
			},
		);
	});

	test("list (yaml)", async ({ testCliCommand }) => {
		await testCliCommand(["bucket", "list", ...SCOPE], {
			mockDir: "single_org",
		});
	});

	test("list with table output", async ({ testCliCommand }) => {
		await testCliCommand(["bucket", "list", ...SCOPE], {
			mockDir: "single_org",
			outputTable: true,
		});
	});

	test("ls alias lists buckets", async ({ testCliCommand }) => {
		await testCliCommand(["bucket", "ls", ...SCOPE], {
			mockDir: "single_org",
		});
	});

	test("buckets primary name lists buckets", async ({ testCliCommand }) => {
		await testCliCommand(["buckets", "list", ...SCOPE], {
			mockDir: "single_org",
		});
	});

	test("delete", async ({ testCliCommand }) => {
		await testCliCommand(["bucket", "delete", "my-bucket", ...SCOPE], {
			mockDir: "single_org",
			stderr: 'Bucket "my-bucket" deleted from branch br-main-branch-123456',
		});
	});

	test("rm alias deletes a bucket", async ({ testCliCommand }) => {
		await testCliCommand(["bucket", "rm", "my-bucket", ...SCOPE], {
			mockDir: "single_org",
			stderr: 'Bucket "my-bucket" deleted from branch br-main-branch-123456',
		});
	});

	test("delete reports a helpful error when the bucket is missing", async ({
		testCliCommand,
	}) => {
		await testCliCommand(["bucket", "delete", "no-such-bucket", ...SCOPE], {
			mockDir: "single_org",
			code: 1,
			stderr: 'ERROR: Bucket "no-such-bucket" not found on branch br-main-branch-123456.',
		});
	});

	test("object list outside a linked directory uses the project a project-scoped key is limited to", async ({
		testCliCommand,
	}) => {
		const { stdout } = await testCliCommand(
			["bucket", "object", "list", "assets"],
			{
				mockDir: "project-key",
				cwd: TEST_TMP,
				snapshot: false,
			},
		);
		expect(stdout).toContain("logo.png");
	});

	test("object list with a typed --org-id uses the project a project-scoped key is limited to", async ({
		testCliCommand,
	}) => {
		const { stdout } = await testCliCommand(
			["bucket", "object", "list", "assets", "--org-id", "test-org-123"],
			{
				mockDir: "project-key",
				cwd: TEST_TMP,
				snapshot: false,
			},
		);
		expect(stdout).toContain("logo.png");
	});

	test("object list outside a linked directory names the missing link when the refusal names no project", async ({
		testCliCommand,
	}) => {
		await testCliCommand(["bucket", "object", "list", "assets"], {
			mockDir: "project-key-unnamed",
			cwd: TEST_TMP,
			code: 1,
			snapshot: false,
			stderr: "ERROR: No Neon project is linked here, and a project-scoped API key cannot list projects to pick one (not allowed to perform actions outside the project this key is scoped to). Run the command from the directory you linked with `neon link`, pass --project-id, or set NEON_PROJECT_ID (and pass --branch for a branch other than the default).",
		});
	});

	test("object list outside a linked directory keeps a coded SSO error's own message", async ({
		testCliCommand,
	}) => {
		await testCliCommand(["bucket", "object", "list", "assets"], {
			mockDir: "project-key-sso",
			cwd: TEST_TMP,
			code: 1,
			snapshot: false,
			stderr: "ERROR: This organization only accepts organization API keys.",
		});
	});

	test("object list", async ({ testCliCommand }) => {
		await testCliCommand(
			["bucket", "object", "list", "my-bucket", ...SCOPE],
			{
				mockDir: "single_org",
			},
		);
	});

	test("object list with table output", async ({ testCliCommand }) => {
		await testCliCommand(
			["bucket", "object", "list", "my-bucket", ...SCOPE],
			{
				mockDir: "single_org",
				outputTable: true,
			},
		);
	});

	test("object list with table output shows only folders when every object is nested", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			["bucket", "object", "list", "folders-only", ...SCOPE],
			{
				mockDir: "single_org",
				outputTable: true,
				snapshot: false,
				stdout: "folders Name hello/",
			},
		);
	});

	test("object list with table output reports an empty bucket", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			["bucket", "object", "list", "empty-bucket", ...SCOPE],
			{
				mockDir: "single_org",
				outputTable: true,
				snapshot: false,
				stdout: "No objects found.",
			},
		);
	});

	test("object ls alias", async ({ testCliCommand }) => {
		await testCliCommand(
			["bucket", "object", "ls", "my-bucket", ...SCOPE],
			{
				mockDir: "single_org",
			},
		);
	});

	// The objects mock echoes the received query back into the response, so the
	// snapshot proves prefix/delimiter/limit were actually forwarded (it would
	// differ if a param were dropped).
	test("object list forwards prefix, delimiter and limit", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			[
				"bucket",
				"object",
				"list",
				"my-bucket/logs/",
				"--delimiter",
				"/",
				"--limit",
				"100",
				...SCOPE,
			],
			{ mockDir: "single_org" },
		);
	});

	test("object list with fully implicit project/branch resolution", async ({
		testCliCommand,
	}) => {
		await testCliCommand(["bucket", "object", "list", "my-bucket"], {
			mockDir: "single_org",
		});
	});

	// The default listing collapses folders like `aws s3 ls`: the CLI sends
	// `delimiter=/` even though the user passed neither flag. The mock echoes the
	// query, so the snapshot's `delimiter: /` proves the default is forwarded, and
	// the response carries both folders and object keys.
	test('object list defaults to the folder-collapsed view (delimiter "/")', async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			["bucket", "object", "list", "my-bucket", ...SCOPE],
			{
				mockDir: "single_org",
			},
		);
	});

	// --recursive flattens the listing: no delimiter is sent, so the backend
	// returns every nested key. The snapshot's empty `delimiter` proves it.
	test("object list --recursive sends no delimiter (flat listing)", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			["bucket", "object", "list", "my-bucket", "--recursive", ...SCOPE],
			{ mockDir: "single_org" },
		);
	});

	test("object list --recursive with --delimiter is rejected client-side", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			[
				"bucket",
				"object",
				"list",
				"my-bucket",
				"--recursive",
				"--delimiter",
				"/",
				...SCOPE,
			],
			{
				mockDir: "single_org",
				code: 1,
				stderr: "ERROR: --recursive and --delimiter cannot be used together. Use --recursive for a flat listing, or --delimiter to collapse on a separator.",
			},
		);
	});

	// An explicit empty delimiter overrides the default and lists flat without
	// --recursive; the snapshot's empty `delimiter` proves the explicit value is
	// honoured rather than falling back to "/".
	test("object list with an explicit empty --delimiter lists flat", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			[
				"bucket",
				"object",
				"list",
				"my-bucket",
				"--delimiter",
				"",
				...SCOPE,
			],
			{ mockDir: "single_org" },
		);
	});

	// --output json must surface the collapsed folders (CommonPrefixes) alongside
	// the object keys, so a folder-collapsed default is machine-readable too.
	test("object list --output json includes folders (prefixes) and keys", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			["bucket", "object", "list", "my-bucket", ...SCOPE],
			{
				mockDir: "single_org",
				output: "json",
			},
		);
	});

	// A folder-collapsed listing can return folders and no objects: every key sits
	// inside a folder, so nothing lives directly at the prefix. The bucket is not
	// empty, and "No objects found." under the folders table read as if it were.
	test("object list with only folders does not claim the bucket is empty", async ({
		testCliCommand,
	}) => {
		const { stdout } = await testCliCommand(
			["bucket", "object", "list", "folders-only", ...SCOPE],
			{
				mockDir: "single_org",
				outputTable: true,
				stdout: 'folders Name images/ logs/ No objects directly under "folders-only". List one of the folders above, or pass --recursive to list every key.',
			},
		);
		expect(stdout).not.toContain("No objects found.");
	});

	test("object list with only folders names the prefix it listed", async ({
		testCliCommand,
	}) => {
		const { stdout } = await testCliCommand(
			["bucket", "object", "list", "folders-only/logs/", ...SCOPE],
			{ mockDir: "single_org", outputTable: true },
		);
		expect(stdout).toContain(
			'No objects directly under "folders-only/logs/".',
		);
		expect(stdout).not.toContain("No objects found.");
	});

	test("object list with an explicit delimiter suggests replacing it with --recursive", async ({
		testCliCommand,
	}) => {
		const { stdout } = await testCliCommand(
			[
				"bucket",
				"object",
				"list",
				"folders-only",
				"--delimiter",
				"/",
				...SCOPE,
			],
			{ mockDir: "single_org", outputTable: true },
		);
		expect(stdout).toContain("replace --delimiter with --recursive");
		expect(stdout).not.toContain("or pass --recursive");
	});

	// A listing with neither folders nor objects is genuinely empty, so it keeps
	// the plain message.
	test("object list of an empty bucket still reports No objects found.", async ({
		testCliCommand,
	}) => {
		await testCliCommand(["bucket", "object", "list", "empty", ...SCOPE], {
			mockDir: "single_org",
			outputTable: true,
			stdout: "No objects found.",
		});
	});

	// --recursive is the way out the folders-only message points at: every nested
	// key comes back as an object, so only the objects table is printed.
	test("object list --recursive of nested keys prints only the objects table", async ({
		testCliCommand,
	}) => {
		const { stdout } = await testCliCommand(
			[
				"bucket",
				"object",
				"list",
				"objects-only",
				"--recursive",
				...SCOPE,
			],
			{ mockDir: "single_org", outputTable: true },
		);
		expect(stdout).toContain("images/logo.png");
		expect(stdout).not.toContain("folders");
		expect(stdout).not.toContain("No objects");
	});

	// -o json and -o yaml are the machine contract: the response is printed as
	// returned, with none of the human-readable guidance.
	test("object list of only folders keeps json and yaml output structured", async ({
		testCliCommand,
	}) => {
		const response = {
			folders: ["images/", "logs/"],
			objects: [],
			prefix: "",
			next_cursor: "",
			is_truncated: false,
		};
		const json = await testCliCommand(
			["bucket", "object", "list", "folders-only", ...SCOPE],
			{ mockDir: "single_org", output: "json" },
		);
		expect(JSON.parse(json.stdout)).toEqual(response);
		const yaml = await testCliCommand(
			["bucket", "object", "list", "folders-only", ...SCOPE],
			{ mockDir: "single_org", output: "yaml" },
		);
		expect(YAML.parse(yaml.stdout)).toEqual(response);
	});

	// Folders and objects share one paged listing, so a page of only folders says
	// nothing about the objects directly at the prefix: they can sit on the next
	// page. Claiming there are none would be wrong, so the page stays silent and
	// the pagination hint explains there is more.
	test("object list of a truncated page of only folders does not claim there are no objects", async ({
		testCliCommand,
	}) => {
		const { stdout } = await testCliCommand(
			["bucket", "object", "list", "paged-folders", ...SCOPE],
			{
				mockDir: "single_org",
				outputTable: true,
				stdout: "folders Name images/",
				stderr: "More results available. Re-run with --cursor page-2 to fetch the next page.",
			},
		);
		expect(stdout).not.toContain("No objects");
	});

	// The same holds for a page that resumes from --cursor: the objects directly
	// at the prefix can have been on an earlier page the CLI cannot see.
	test("object list --cursor to a last page of only folders does not claim there are no objects", async ({
		testCliCommand,
	}) => {
		const { stdout } = await testCliCommand(
			[
				"bucket",
				"object",
				"list",
				"paged-folders",
				"--cursor",
				"page-2",
				...SCOPE,
			],
			{
				mockDir: "single_org",
				outputTable: true,
				stdout: "folders Name logs/",
				stderr: "",
			},
		);
		expect(stdout).not.toContain("No objects");
	});

	test("object get downloads to the given file", async ({
		testCliCommand,
	}) => {
		const dest = join(TEST_TMP, "downloaded.txt");
		await testCliCommand(
			[
				"bucket",
				"object",
				"get",
				"my-bucket/hello.txt",
				"--file",
				dest,
				...SCOPE,
			],
			{
				mockDir: "single_org",
				stderr: `Object "hello.txt" downloaded from bucket "my-bucket" on branch br-main-branch-123456 to ${dest}`,
			},
		);
		expect(readFileSync(dest, "utf8")).toEqual("hello world\n");
	});

	test("object get downloads a nested key", async ({ testCliCommand }) => {
		const dest = join(TEST_TMP, "nested.txt");
		await testCliCommand(
			[
				"bucket",
				"object",
				"get",
				"my-bucket/dir/file.txt",
				"--file",
				dest,
				...SCOPE,
			],
			{
				mockDir: "single_org",
				stderr: `Object "dir/file.txt" downloaded from bucket "my-bucket" on branch br-main-branch-123456 to ${dest}`,
			},
		);
		expect(readFileSync(dest, "utf8")).toEqual("nested file contents\n");
	});

	test("object get without a key is rejected client-side", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			["bucket", "object", "get", "my-bucket", ...SCOPE],
			{
				mockDir: "single_org",
				code: 1,
				stderr: "ERROR: Object target must be in the form <bucket>/<key>.",
			},
		);
	});

	test("object get surfaces the server message when the object is missing", async ({
		testCliCommand,
	}) => {
		const dest = join(TEST_TMP, "missing.txt");
		await testCliCommand(
			[
				"bucket",
				"object",
				"get",
				"my-bucket/missing.txt",
				"--file",
				dest,
				...SCOPE,
			],
			{
				mockDir: "single_org",
				code: 1,
				stderr: "ERROR: Not Found",
			},
		);
	});

	test("object put streams the file to the presigned URL with the returned headers", async ({
		testCliCommand,
	}) => {
		const src = join(TEST_TMP, "to-upload.txt");
		writeFileSync(src, "upload me\n");
		const sink = join(TEST_TMP, "put-sink.json");
		process.env.NEONCTL_TEST_UPLOAD_SINK = sink;
		const presignSink = join(TEST_TMP, "presign-sink.json");
		process.env.NEONCTL_TEST_PRESIGN_SINK = presignSink;

		await testCliCommand(
			[
				"bucket",
				"object",
				"put",
				"my-bucket/upload.txt",
				"--file",
				src,
				"--content-type",
				"text/plain",
				...SCOPE,
			],
			{
				mockDir: "single_org",
				stderr:
					'File "' +
					src +
					'" uploaded to "upload.txt" in bucket "my-bucket" on branch br-main-branch-123456',
			},
		);

		// The presign request hit the unified `/presign` endpoint with the
		// upload discriminator in the body.
		const presigned = JSON.parse(readFileSync(presignSink, "utf8"));
		expect(presigned.operation).toEqual("upload");

		const captured = JSON.parse(readFileSync(sink, "utf8"));
		// The exact file bytes reached the presigned URL...
		expect(captured.body).toEqual("upload me\n");
		// ...the presigned headers were forwarded verbatim...
		expect(captured.signed).toEqual("yes");
		expect(captured.contentType).toEqual("text/plain");
		// ...and the size was sent as Content-Length (streamed, not chunked).
		expect(captured.contentLength).toEqual("10");
	});

	test("object put rejects a file over the 100 MB limit before any HTTP", async ({
		testCliCommand,
	}) => {
		// 100 MB + 1 byte. Sparse-allocated via truncate so the test stays fast and
		// cheap on disk. No presign/PUT mock is hit because the cap is enforced
		// client-side before any network round-trip.
		const tooBig = join(TEST_TMP, "too-big.bin");
		const size = 100 * 1024 * 1024 + 1;
		const fd = openSync(tooBig, "w");
		ftruncateSync(fd, size);
		closeSync(fd);

		await testCliCommand(
			[
				"bucket",
				"object",
				"put",
				"my-bucket/upload.txt",
				"--file",
				tooBig,
				...SCOPE,
			],
			{
				mockDir: "single_org",
				code: 1,
				stderr:
					'ERROR: File "' +
					tooBig +
					'" is ' +
					String(size) +
					" bytes, which exceeds the 104857600-byte (100 MB) single-upload limit. Larger objects are not supported yet.",
			},
		);
	});

	test("object put without a key is rejected client-side", async ({
		testCliCommand,
	}) => {
		const src = join(TEST_TMP, "no-key.txt");
		writeFileSync(src, "x");
		await testCliCommand(
			["bucket", "object", "put", "my-bucket", "--file", src, ...SCOPE],
			{
				mockDir: "single_org",
				code: 1,
				stderr: "ERROR: Object target must be in the form <bucket>/<key>.",
			},
		);
	});

	test("object put without a bucket is rejected client-side", async ({
		testCliCommand,
	}) => {
		const src = join(TEST_TMP, "no-bucket.txt");
		writeFileSync(src, "x");
		await testCliCommand(
			["bucket", "object", "put", "/upload.txt", "--file", src, ...SCOPE],
			{
				mockDir: "single_org",
				code: 1,
				stderr: "ERROR: Object target must be in the form <bucket>/<key>.",
			},
		);
	});

	test("object put requires --file", async ({ testCliCommand }) => {
		await testCliCommand(
			["bucket", "object", "put", "my-bucket/upload.txt", ...SCOPE],
			{
				mockDir: "single_org",
				code: 1,
			},
		);
	});

	test("object put surfaces the server message when presign fails", async ({
		testCliCommand,
	}) => {
		const src = join(TEST_TMP, "orphan.txt");
		writeFileSync(src, "x");
		await testCliCommand(
			[
				"bucket",
				"object",
				"put",
				"my-bucket/missing-bucket-key.txt",
				"--file",
				src,
				...SCOPE,
			],
			{
				mockDir: "single_org",
				code: 1,
				stderr: "ERROR: Not Found",
			},
		);
	});

	test("object put surfaces the server message when presign fails with 403", async ({
		testCliCommand,
	}) => {
		// The console rejects the presign with 403 (no write permission) and a
		// structured `{ message }` body. The CLI must surface that message, not a
		// bare `Request failed with status code 403`.
		const src = join(TEST_TMP, "forbidden.txt");
		writeFileSync(src, "x");
		await testCliCommand(
			[
				"bucket",
				"object",
				"put",
				"my-bucket/forbidden-key.txt",
				"--file",
				src,
				...SCOPE,
			],
			{
				mockDir: "single_org",
				code: 1,
				stderr: "ERROR: You do not have permission to write to this bucket.",
			},
		);
	});

	test("object put surfaces a clean status error when presign fails without a message body", async ({
		testCliCommand,
	}) => {
		// A non-404 presign failure whose body carries no usable `{ message }`
		// must still yield a clean, status-bearing error (never a bare axios
		// string) and must not leak a signed URL.
		const src = join(TEST_TMP, "forbidden-nobody.txt");
		writeFileSync(src, "x");
		await testCliCommand(
			[
				"bucket",
				"object",
				"put",
				"my-bucket/forbidden-nobody.txt",
				"--file",
				src,
				...SCOPE,
			],
			{
				mockDir: "single_org",
				code: 1,
				stderr: 'ERROR: Failed to presign upload for "forbidden-nobody.txt" in bucket "my-bucket" on branch br-main-branch-123456 (HTTP 403): Request failed with status code 403',
			},
		);
	});

	test("object put surfaces a clean error when the presigned PUT fails", async ({
		testCliCommand,
	}) => {
		// Presign succeeds, but the data-plane PUT answers 403 (e.g. an expired
		// URL). The CLI must surface a clean error with the HTTP status and must
		// NOT leak the raw axios error or the presigned URL.
		const src = join(TEST_TMP, "put-fails.txt");
		writeFileSync(src, "x");
		process.env.NEONCTL_TEST_UPLOAD_FAIL_STATUS = "403";
		await testCliCommand(
			[
				"bucket",
				"object",
				"put",
				"my-bucket/upload.txt",
				"--file",
				src,
				...SCOPE,
			],
			{
				mockDir: "single_org",
				code: 1,
				stderr:
					'ERROR: Failed to upload "' +
					src +
					'" to "upload.txt" in bucket "my-bucket" on branch br-main-branch-123456 (HTTP 403): Request failed with status code 403',
			},
		);
	});

	test("object delete", async ({ testCliCommand }) => {
		await testCliCommand(
			["bucket", "object", "delete", "my-bucket/hello.txt", ...SCOPE],
			{
				mockDir: "single_org",
				stderr: 'Object "hello.txt" deleted from bucket "my-bucket" on branch br-main-branch-123456',
			},
		);
	});

	test("object delete a nested key", async ({ testCliCommand }) => {
		await testCliCommand(
			["bucket", "object", "delete", "my-bucket/dir/file.txt", ...SCOPE],
			{
				mockDir: "single_org",
				stderr: 'Object "dir/file.txt" deleted from bucket "my-bucket" on branch br-main-branch-123456',
			},
		);
	});

	test("object rm alias", async ({ testCliCommand }) => {
		await testCliCommand(
			["bucket", "object", "rm", "my-bucket/hello.txt", ...SCOPE],
			{
				mockDir: "single_org",
				stderr: 'Object "hello.txt" deleted from bucket "my-bucket" on branch br-main-branch-123456',
			},
		);
	});

	test("object delete surfaces the server message when missing", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			["bucket", "object", "delete", "my-bucket/missing.txt", ...SCOPE],
			{
				mockDir: "single_org",
				code: 1,
				stderr: "ERROR: Not Found",
			},
		);
	});

	test("object delete --recursive removes every object under the prefix", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			[
				"bucket",
				"object",
				"delete",
				"my-bucket/logs/",
				"--recursive",
				...SCOPE,
			],
			{
				mockDir: "single_org",
				stderr: 'Deleted 3 object(s) under prefix "logs/" from bucket "my-bucket" on branch br-main-branch-123456',
			},
		);
	});

	test("object delete --recursive rejects a prefix without a trailing slash", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			[
				"bucket",
				"object",
				"delete",
				"my-bucket/logs",
				"--recursive",
				...SCOPE,
			],
			{
				mockDir: "single_org",
				code: 1,
				stderr: 'ERROR: Recursive delete requires a prefix ending in "/" (got "logs").',
			},
		);
	});

	test("object delete --recursive rejects an empty prefix", async ({
		testCliCommand,
	}) => {
		await testCliCommand(
			[
				"bucket",
				"object",
				"delete",
				"my-bucket/",
				"--recursive",
				...SCOPE,
			],
			{
				mockDir: "single_org",
				code: 1,
				stderr: 'ERROR: Recursive delete requires a non-empty prefix ending in "/".',
			},
		);
	});
});
