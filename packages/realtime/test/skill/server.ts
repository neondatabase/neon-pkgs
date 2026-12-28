import { createRealtime, rawSql } from "@neon/realtime/server";

export interface Note {
	id: string;
	body: string;
}

const realtime = createRealtime({
	secret: process.env.NEON_REALTIME_SECRET ?? "",
	db: new URL(process.env.DATABASE_URL ?? "").pathname.slice(1),
});

// `POST /api/notes/live` answers with this object as JSON. Take `userId` from the
// session there: whoever holds the object can read the rows.
export const sealNotes = (userId: string) =>
	realtime.seal({
		query: rawSql<Note>("select id, body from notes where author = $1", [
			userId,
		]),
	});
