import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	loadEnvFileIntoProcess,
	mergeEnvContent,
	readEnvFile,
	resolveEnvFilePath,
} from "./env_file.js";

describe("mergeEnvContent", () => {
	it("writes keys into an empty file with a trailing newline", () => {
		const { content, written } = mergeEnvContent("", {
			DATABASE_URL: "postgres://x",
		});
		expect(content).toBe("DATABASE_URL=postgres://x\n");
		expect(written).toEqual(["DATABASE_URL"]);
	});

	it("updates an existing key in place, preserving position and other lines", () => {
		const original = [
			"# my env",
			"FOO=bar",
			"DATABASE_URL=postgres://old",
			"BAZ=qux",
			"",
		].join("\n");
		const { content } = mergeEnvContent(original, {
			DATABASE_URL: "postgres://new",
		});
		expect(content).toBe(
			[
				"# my env",
				"FOO=bar",
				"DATABASE_URL=postgres://new",
				"BAZ=qux",
			].join("\n") + "\n",
		);
	});

	it("appends new keys after existing content", () => {
		const original = "FOO=bar\n";
		const { content, written } = mergeEnvContent(original, {
			DATABASE_URL: "postgres://x",
			NEON_AUTH_BASE_URL: "https://auth",
		});
		expect(content).toBe(
			[
				"FOO=bar",
				"DATABASE_URL=postgres://x",
				"NEON_AUTH_BASE_URL=https://auth",
			].join("\n") + "\n",
		);
		expect(written).toEqual(["DATABASE_URL", "NEON_AUTH_BASE_URL"]);
	});

	it("preserves comments and blank lines, and a leading `export`", () => {
		const original = [
			"# header",
			"",
			"export DATABASE_URL=old",
			"# trailing comment",
		].join("\n");
		const { content } = mergeEnvContent(original, { DATABASE_URL: "new" });
		// The `export ` form is matched for the key, replaced with the canonical KEY=value.
		expect(content).toContain("# header");
		expect(content).toContain("# trailing comment");
		expect(content).toContain("DATABASE_URL=new");
	});

	it("quotes values that contain special characters", () => {
		const { content } = mergeEnvContent("", {
			DATABASE_URL: "postgres://u:p w@h/db?x=1",
		});
		expect(content).toBe('DATABASE_URL="postgres://u:p w@h/db?x=1"\n');
	});

	it("is a no-op for empty updates", () => {
		const original = "FOO=bar\n";
		const { content, written } = mergeEnvContent(original, {});
		expect(content).toBe(original);
		expect(written).toEqual([]);
	});

	it("does not accumulate trailing blank lines across merges", () => {
		const first = mergeEnvContent("", { A: "1" }).content;
		const second = mergeEnvContent(first, { B: "2" }).content;
		expect(second).toBe("A=1\nB=2\n");
	});

	it("prunes managed keys absent from updates, keeping unmanaged lines", () => {
		const original = [
			"# app",
			"APP_NAME=demo",
			"DATABASE_URL=postgres://old",
			"NEON_AUTH_BASE_URL=https://stale-auth",
			"NEON_AUTH_JWKS_URL=https://stale-auth/jwks",
			"NEON_DATA_API_URL=https://stale-data-api",
			"",
		].join("\n");
		const { content, written, removed } = mergeEnvContent(
			original,
			{ DATABASE_URL: "postgres://new" },
			{
				managedKeys: [
					"DATABASE_URL",
					"NEON_AUTH_BASE_URL",
					"NEON_AUTH_JWKS_URL",
					"NEON_DATA_API_URL",
				],
			},
		);
		// The owned auth / data-api vars not in the pull are dropped; the user's own lines stay.
		expect(content).toBe(
			["# app", "APP_NAME=demo", "DATABASE_URL=postgres://new"].join(
				"\n",
			) + "\n",
		);
		expect(written).toEqual(["DATABASE_URL"]);
		expect(removed).toEqual([
			"NEON_AUTH_BASE_URL",
			"NEON_AUTH_JWKS_URL",
			"NEON_DATA_API_URL",
		]);
	});

	it("never prunes a key outside managedKeys even when absent from updates", () => {
		const original =
			"OPENAI_API_KEY=user-own-key\nDATABASE_URL=postgres://old\n";
		const { content, removed } = mergeEnvContent(
			original,
			{ DATABASE_URL: "postgres://new" },
			// OPENAI_API_KEY is intentionally NOT owned (it collides with the user's own key).
			{ managedKeys: ["DATABASE_URL", "NEON_AUTH_BASE_URL"] },
		);
		expect(content).toContain("OPENAI_API_KEY=user-own-key");
		expect(removed).toEqual([]);
	});

	it("prunes managed keys even when updates is empty", () => {
		const { content, removed } = mergeEnvContent(
			"KEEP=1\nNEON_DATA_API_URL=https://stale\n",
			{},
			{ managedKeys: ["NEON_DATA_API_URL"] },
		);
		expect(content).toBe("KEEP=1\n");
		expect(removed).toEqual(["NEON_DATA_API_URL"]);
	});
});

describe("resolveEnvFilePath", () => {
	let cwd: string;
	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "neonctl-envfile-"));
	});
	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	it("uses an explicit --file when given", () => {
		expect(resolveEnvFilePath({ cwd: cwd }, ".env.preview")).toBe(
			join(cwd, ".env.preview"),
		);
	});

	it("keeps an absolute --file instead of joining it onto cwd", () => {
		const absolute = join(tmpdir(), "neonctl-elsewhere", ".env.prod");
		expect(resolveEnvFilePath({ cwd: cwd }, absolute)).toBe(absolute);
	});

	it("defaults to .env.local when no .env exists", () => {
		expect(resolveEnvFilePath({ cwd: cwd })).toBe(join(cwd, ".env.local"));
	});

	it("uses an existing .env when present (vercel-style)", () => {
		writeFileSync(join(cwd, ".env"), "EXISTING=1\n");
		expect(resolveEnvFilePath({ cwd: cwd })).toBe(join(cwd, ".env"));
	});

	it("defaults to .env in a Nuxt app, the only file nuxt dev loads", () => {
		writeFileSync(join(cwd, "nuxt.config.ts"), "export default {}\n");
		expect(resolveEnvFilePath({ cwd: cwd })).toBe(join(cwd, ".env"));
	});

	it("keeps an existing .env.local in a Nuxt app", () => {
		writeFileSync(join(cwd, "nuxt.config.ts"), "export default {}\n");
		writeFileSync(join(cwd, ".env.local"), "EXISTING=1\n");
		expect(resolveEnvFilePath({ cwd: cwd })).toBe(join(cwd, ".env.local"));
	});
});

describe("readEnvFile", () => {
	let cwd: string;
	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "neonctl-readenv-"));
	});
	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	it("parses assignments, ignoring comments / blanks and unquoting values", () => {
		const path = join(cwd, ".env");
		writeFileSync(
			path,
			[
				"# a comment",
				"",
				"PLAIN=value",
				"export EXPORTED=exp",
				'QUOTED="has space"',
				"SINGLE='single'",
				"not an assignment",
			].join("\n"),
		);
		expect(readEnvFile(path)).toEqual({
			PLAIN: "value",
			EXPORTED: "exp",
			QUOTED: "has space",
			SINGLE: "single",
		});
	});

	it("keeps `=` characters inside a value", () => {
		const path = join(cwd, ".env");
		writeFileSync(
			path,
			"DATABASE_URL=postgres://u:p@h/db?sslmode=require&options=-c%20a=b\n",
		);
		expect(readEnvFile(path).DATABASE_URL).toBe(
			"postgres://u:p@h/db?sslmode=require&options=-c%20a=b",
		);
	});

	it("drops a comment that follows a value", () => {
		const path = join(cwd, ".env");
		writeFileSync(
			path,
			[
				'STRIPE_SECRET_KEY="sk_test_abc123" # test mode key',
				"SMTP_PORT=587 # TLS",
				"SINGLE='single' # note",
				"BACKTICK=`tick`\t# note",
				"EMPTY= # nothing set",
			].join("\n"),
		);
		expect(readEnvFile(path)).toEqual({
			STRIPE_SECRET_KEY: "sk_test_abc123",
			SMTP_PORT: "587",
			SINGLE: "single",
			BACKTICK: "tick",
			EMPTY: "",
		});
	});

	it("keeps a `#` inside quotes, and one that no whitespace precedes", () => {
		const path = join(cwd, ".env");
		writeFileSync(
			path,
			[
				'QUOTED="a # b" # note',
				"SINGLE='a#b'",
				'ESCAPED="say \\"hi\\" # still the value" # note',
				"DOCS_URL=https://x.test/p#frag",
				"COLOR=#fff",
				"SMTP_PASSWORD=p#ss",
				"TITLE=Issue #5",
				'UNCLOSED="abc # note',
			].join("\n"),
		);
		expect(readEnvFile(path)).toEqual({
			QUOTED: "a # b",
			SINGLE: "a#b",
			ESCAPED: 'say "hi" # still the value',
			DOCS_URL: "https://x.test/p#frag",
			COLOR: "#fff",
			SMTP_PASSWORD: "p#ss",
			// Whitespace then `#` is a comment, in a value as after one.
			TITLE: "Issue",
			UNCLOSED: '"abc',
		});
	});

	it("drops a comment after the closing quote of a multi-line value", () => {
		const path = join(cwd, ".env");
		writeFileSync(path, 'CERT="line one\nline two" # the cert\nAFTER=1\n');
		expect(readEnvFile(path)).toEqual({
			CERT: "line one\nline two",
			AFTER: "1",
		});
	});

	it("reads back a value with a `#` that mergeEnvContent wrote", () => {
		const path = join(cwd, ".env");
		const { content } = mergeEnvContent("", {
			DOCS_URL: "https://x.test/p#frag",
			NOTE: "a # b",
		});
		writeFileSync(path, content);
		expect(readEnvFile(path)).toEqual({
			DOCS_URL: "https://x.test/p#frag",
			NOTE: "a # b",
		});
	});

	it("throws when the file does not exist", () => {
		expect(() => readEnvFile(join(cwd, "missing.env"))).toThrow(
			/Env file not found/,
		);
	});
});

describe("loadEnvFileIntoProcess", () => {
	let cwd: string;
	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "neonctl-loadenv-"));
	});
	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
		delete process.env.NEONCTL_TEST_LOADENV_NEW;
		delete process.env.NEONCTL_TEST_LOADENV_EXISTING;
	});

	it("sets unset vars but never overrides existing process.env entries", () => {
		process.env.NEONCTL_TEST_LOADENV_EXISTING = "from-process";
		const path = join(cwd, ".env");
		writeFileSync(
			path,
			"NEONCTL_TEST_LOADENV_NEW=from-file\nNEONCTL_TEST_LOADENV_EXISTING=from-file\n",
		);

		const applied = loadEnvFileIntoProcess(path);

		expect(process.env.NEONCTL_TEST_LOADENV_NEW).toBe("from-file");
		expect(process.env.NEONCTL_TEST_LOADENV_EXISTING).toBe("from-process");
		expect(applied).toEqual(["NEONCTL_TEST_LOADENV_NEW"]);
	});
});
