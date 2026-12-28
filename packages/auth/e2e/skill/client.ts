import { createAuthClient } from "@neon/auth";
import { authBaseUrl } from "../helpers";

export const auth = createAuthClient(authBaseUrl());
