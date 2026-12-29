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
	const lines = markdown.split("\n").map(cellsOf);
	const header = lines.findIndex(
		(cells) => cells?.[0] === "Region" && cells.includes(product),
	);
	const column = lines[header]?.indexOf(product);
	if (column === undefined) return undefined;
	const regions: string[] = [];
	for (const cells of lines.slice(header + 1)) {
		if (cells === undefined) break;
		const id = /^`([a-z0-9-]+)`/.exec(cells[0] ?? "")?.[1];
		if (id !== undefined && cells[column] === "✅") regions.push(id);
	}
	return regions.length > 0 ? regions : undefined;
};

/** Undefined for a line that is no table row. */
const cellsOf = (line: string): string[] | undefined =>
	line.startsWith("|")
		? line
				.split("|")
				.slice(1, -1)
				.map((cell) => cell.trim())
		: undefined;
