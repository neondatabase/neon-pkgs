export async function acquireToken(
	callback: () => string | Promise<string>,
): Promise<string> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			Promise.resolve().then(callback),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("Token acquisition timed out")),
					10_000,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}
