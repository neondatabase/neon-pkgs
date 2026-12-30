import type { Pool, PoolClient } from "pg";

export interface CheckedOut {
	client: PoolClient;
	/** `reusable: false` closes the connection, which ends any transaction left open on it. */
	release: (options: { reusable: boolean }) => void;
}

export async function checkOut(pool: Pool): Promise<CheckedOut> {
	const client = await pool.connect();
	// Without a listener, losing an idle connection ends the process. The next query on the
	// client reports the loss.
	const ignore = () => {};
	client.on("error", ignore);
	return {
		client,
		release: ({ reusable }) => {
			if (reusable) client.off("error", ignore);
			client.release(!reusable);
		},
	};
}
