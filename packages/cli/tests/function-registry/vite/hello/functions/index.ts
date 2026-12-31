import { tokenAuth } from "@/server/auth";

export default tokenAuth((user: string) => `Hello, ${user}`);
