/** How often and how long to wait for a Realtime change to be applied. */
export const realtimePoll = (): { intervalMs: number; timeoutMs: number } => ({
	intervalMs: Number(process.env.NEON_REALTIME_POLL_INTERVAL_MS) || 1_000,
	timeoutMs: Number(process.env.NEON_REALTIME_POLL_TIMEOUT_MS) || 60_000,
});
