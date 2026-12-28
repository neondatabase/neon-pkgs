import { race } from "@neon/verify";
import type { Pool } from "pg";

// The code under test. Its UPDATE waits for the lock on the row.
async function takeSeat(pool: Pool) {
	const { rowCount } = await pool.query(
		"UPDATE workspaces SET seats = seats - 1 WHERE id = 1 AND seats > 0",
	);
	return rowCount === 1 ? 201 : 409;
}

// `pool` needs one connection per call and one for `hold`.
export const raceForLastSeat = (pool: Pool) =>
	race(pool, {
		hold: (client) =>
			client.query("SELECT 1 FROM workspaces WHERE id = 1 FOR UPDATE"),
		calls: [() => takeSeat(pool), () => takeSeat(pool)],
	});
