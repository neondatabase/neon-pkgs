import { Await, createFileRoute } from "@tanstack/react-router";
import { Suspense } from "react";

export const Route = createFileRoute("/slow")({
	loader: () => ({
		late: new Promise<string>((resolve) =>
			setTimeout(resolve, 1_000, "late content"),
		),
	}),
	component: () => (
		<Suspense fallback={<p>early content</p>}>
			<Await promise={Route.useLoaderData().late}>
				{(text) => <p>{text}</p>}
			</Await>
		</Suspense>
	),
});
