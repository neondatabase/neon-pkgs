/** The page that errors of `@neon/config` link to for a product the project's region lacks. */
export const PRODUCT_AVAILABILITY_URL =
	"https://neon.com/docs/introduction/regions#product-availability";

const TIMEOUT_MS = 3_000;

/**
 * The regions that have a product, read from the table in the docs because no Neon API reports
 * them. Undefined when the page can't be read: the caller's message links to it.
 */
export const regionsWith = async (
	product: string,
): Promise<string[] | undefined> => {
	const page = PRODUCT_AVAILABILITY_URL.replace(/#.*/, ".md");
	try {
		const response = await fetch(page, {
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (!response.ok) return undefined;
		return parseProductRegions(await response.text(), product);
	} catch {
		return undefined;
	}
};

export const parseProductRegions = (
	markdown: string,
	product: string,
): string[] | undefined => {
	const rows = markdown
		.split("\n")
		.filter((line) => line.startsWith("|"))
		.map((line) =>
			line
				.split("|")
				.slice(1, -1)
				.map((cell) => cell.trim()),
		);
	const column = rows
		.find((row) => row[0] === "Region" && row.includes(product))
		?.indexOf(product);
	if (column === undefined) return undefined;
	const regions = rows.flatMap((row) => {
		const id = /^`([a-z0-9-]+)`/.exec(row[0] ?? "")?.[1];
		return id !== undefined && row[column] === "✅" ? [id] : [];
	});
	return regions.length > 0 ? regions : undefined;
};
