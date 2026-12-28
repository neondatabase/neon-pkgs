import { isAuthApiError } from "@neon/auth";
import { auth } from "./client";

export async function signIn(email: string, password: string) {
	try {
		const { data } = await auth.signIn.email({ email, password });
		return data?.user;
	} catch (error) {
		if (isAuthApiError(error) && error.code === "invalid_credentials") {
			return undefined;
		}
		throw error;
	}
}
