/**
 * `@neon/functions/effect` serves an Effect `HttpApi` from a Neon Function.
 *
 * Split from the root entry so importing `@neon/functions` never reaches for `effect`,
 * which is an optional peer.
 */
export { type EffectFunction, toFunction } from "./lib/to-function.js";
