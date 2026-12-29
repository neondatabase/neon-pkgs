// For `bun test`, which takes imports of "vitest" from its own runner. Vitest has globalSetup.
import { afterAll } from "vitest";
import setup from "./postgres.js";

afterAll(await setup());
