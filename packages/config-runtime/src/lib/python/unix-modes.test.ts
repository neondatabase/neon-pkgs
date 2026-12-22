import {
	chmodSync,
	mkdtempSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { bundleMode, fileHandleMode, runsOnLinux } from "./unix-modes.js";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neon-unix-modes-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const file = (name: string, contents: string | Buffer, mode = 0o644) => {
	const path = join(root, name);
	writeFileSync(path, contents);
	chmodSync(path, mode);
	return path;
};

describe("runsOnLinux", () => {
	test.each([
		["an ELF binary", Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]), true],
		["a script with a shebang", "#!/usr/bin/python3.14\nprint(1)\n", true],
		["a Python module", "import os\n", false],
		["a Windows launcher", Buffer.from("MZ\x90\x00"), false],
		["an empty file", "", false],
		["a lone #", "#", false],
	])("%s: %s", async (_case, contents, expected) => {
		await expect(runsOnLinux(file("f", contents))).resolves.toBe(expected);
	});
});

describe("bundleMode", () => {
	test("on macOS and Linux, makes a file readable by all, executable when it is", async () => {
		await expect(bundleMode(file("a", "x", 0o750), "linux")).resolves.toBe(
			0o755,
		);
		// What a umask of 077 leaves.
		await expect(bundleMode(file("c", "x", 0o600), "linux")).resolves.toBe(
			0o644,
		);
		await expect(
			bundleMode(file("b", "#!/bin/sh\n"), "darwin"),
		).resolves.toBe(0o644);
	});

	test("on Windows, judges by content, since there is no executable bit", async () => {
		await expect(
			bundleMode(file("tool", "#!/usr/bin/python3.14\n"), "win32"),
		).resolves.toBe(0o755);
		await expect(
			bundleMode(
				file("ffmpeg", Buffer.from([0x7f, 0x45, 0x4c, 0x46])),
				"win32",
			),
		).resolves.toBe(0o755);
		await expect(
			bundleMode(file("mod.py", "x = 1\n", 0o755), "win32"),
		).resolves.toBe(0o644);
	});
});

describe("fileHandleMode", () => {
	test("on macOS and Linux, takes the mode of the open file, even after its path is replaced", async () => {
		const path = file("tool", "#!/bin/sh\n", 0o750);
		const handle = await open(path, "r");
		try {
			renameSync(file("data", "plain", 0o600), path);
			await expect(
				fileHandleMode(handle, new Uint8Array(), "linux"),
			).resolves.toBe(0o755);
		} finally {
			await handle.close();
		}
	});

	test("on Windows, judges by the bytes it is given", async () => {
		const handle = await open(file("mod", "x = 1\n"), "r");
		try {
			const bytes = (text: string) => new TextEncoder().encode(text);
			await expect(
				fileHandleMode(handle, bytes("#!/bin/sh\n"), "win32"),
			).resolves.toBe(0o755);
			await expect(
				fileHandleMode(handle, bytes("x = 1\n"), "win32"),
			).resolves.toBe(0o644);
		} finally {
			await handle.close();
		}
	});
});
