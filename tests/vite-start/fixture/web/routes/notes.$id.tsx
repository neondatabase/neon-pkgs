import { call } from "@neon/vite/client";
import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/notes/$id")({
	loader: ({ params }) => call("notes.find", { params }),
	component: () => {
		const { title, cookie } = Route.useLoaderData();
		return <h1>{`${title}, cookie: ${cookie}`}</h1>;
	},
});
