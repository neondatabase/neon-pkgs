/**
 * Pieces the generated hook and `/smart-router` scripts share with each other and with the
 * plugin that writes them, defined once and templated into each script's source.
 */

/** Every routed agent's name starts with this; the hook uses it to skip routed spawns. */
export const ROUTED_AGENT_PREFIX = "neon-route-";

/**
 * `modelKey(model)`, as JS source: a model id as the price list spells it. The gateway still
 * reports a routed response's `model` as `system.ai.<id>`, so that prefix is dropped; drop the
 * strip once the gateway echoes the requested id.
 */
export const MODEL_KEY_SOURCE = String.raw`const modelKey = (model) => {
  let name = model.trim().toLowerCase().replace(/\[[^\]]*\]$/, "");
  name = name.slice(name.lastIndexOf("/") + 1);
  // The gateway's response model is system.ai.<id> until it echoes the requested id.
  if (name.startsWith("system.ai.")) name = name.slice("system.ai.".length);
  return name.replace(/\./g, "-");
};`;
