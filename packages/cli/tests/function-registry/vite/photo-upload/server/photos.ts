import { tokenAuth } from "@/server/auth";

export const photos = tokenAuth(() => []);
