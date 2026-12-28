import { tokenAuth } from "@/server/auth";
import { db } from "./db";

export const photos = tokenAuth(() => Object.keys(db));
