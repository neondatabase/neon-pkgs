import { open, stat } from "node:fs/promises";

const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

/**
 * Whether a file can run on Linux: an ELF binary, or a script starting with `#!`. That is
 * what decides it for the kernel, so it stands in for the executable bit where a machine
 * keeps none.
 */
export async function runsOnLinux(path: string): Promise<boolean> {
	const handle = await open(path, "r");
	try {
		const head = Buffer.alloc(4);
		const { bytesRead } = await handle.read(head, 0, 4, 0);
		return (
			(bytesRead === 4 && head.equals(ELF)) ||
			(bytesRead >= 2 && head[0] === 0x23 && head[1] === 0x21)
		);
	} finally {
		await handle.close();
	}
}

/**
 * The Unix permissions a file gets in the bundle: 0o755 for one that runs, 0o644 for any
 * other, so every file is readable whoever the runtime runs as, whatever umask made it. On
 * macOS and Linux a file runs when any of its execute bits is set, which git checkouts and
 * uv's installs set. Windows keeps no executable bit, so there a file that
 * {@link runsOnLinux} counts; without it a console script or a binary a wheel ships (an
 * ffmpeg, a ruff) would fail to start in the VM.
 */
export async function bundleMode(
	path: string,
	platform: NodeJS.Platform = process.platform,
): Promise<number> {
	const executable =
		platform === "win32"
			? await runsOnLinux(path)
			: ((await stat(path)).mode & 0o111) !== 0;
	return executable ? 0o755 : 0o644;
}
