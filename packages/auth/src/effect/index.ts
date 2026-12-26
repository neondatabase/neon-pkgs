/**
 * `@neon/auth/effect`: Neon Auth for an Effect `HttpApi`.
 *
 * Kept out of the other entries because `effect` is an optional peer.
 *
 * @module
 */
export { Auth, type AuthOptions } from "./auth";
export {
	Authenticated,
	CurrentUser,
	type User,
	WrongUser,
} from "./authenticated";
