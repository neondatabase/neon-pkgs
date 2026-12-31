import { type FileHandle, open, stat } from "node:fs/promises";

const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

/** Whether a file starting with `head` is an ELF binary or a `#!` script. */
const startsRunnable = (head: Uint8Array): boolean =>
	(head.length >= 4 && ELF.equals(head.subarray(0, 4))) ||
	(head.length >= 2 && head[0] === 0x23 && head[1] === 0x21);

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
		return startsRunnable(head.subarray(0, bytesRead));
	} finally {
		await handle.close();
	}
}

const modeFor = (executable: boolean): number => (executable ? 0o755 : 0o644);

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
	return modeFor(
		platform === "win32"
			? await runsOnLinux(path)
			: ((await stat(path)).mode & 0o111) !== 0,
	);
}

/**
 * {@link bundleMode} for a file already open and read: the mode of the file `handle` holds,
 * whose bytes are `data`. Neither the path nor the file is opened again, so the mode always
 * describes the same file as the bytes, even if the path is replaced meanwhile.
 */
export async function fileHandleMode(
	handle: FileHandle,
	data: Uint8Array,
	platform: NodeJS.Platform = process.platform,
): Promise<number> {
	return modeFor(
		platform === "win32"
			? startsRunnable(data)
			: ((await handle.stat()).mode & 0o111) !== 0,
	);
}
