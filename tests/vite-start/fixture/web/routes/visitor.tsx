import { createFileRoute } from "@tanstack/react-router";
import { createIsomorphicFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";

const names = ["accept-language", "authorization", "cookie"];
const readVisitor = createIsomorphicFn().server(() => {
	const headers = getRequestHeaders();
	return names.filter((name) => headers.has(name)).join();
});

export const Route = createFileRoute("/visitor")({
	loader: () => readVisitor(),
	component: () => <h1>{`Sent: ${Route.useLoaderData()}`}</h1>,
});
