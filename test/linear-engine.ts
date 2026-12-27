import { LINEAR_ENGINE_VERSION } from "../packages/plugin-linear/src/linear/engine-version";
import * as parts from "../src/linear/engine";

/* Why: Paws ships no Linear, so tests run it from the package's source. It loads only when a test calls it. */
const load = () => require("../packages/plugin-linear/src/linear/engine").linearEngine;
const engine = Object.fromEntries(
  Object.keys(parts).map((name) => [name, (...args: unknown[]) => load()[name](...args)]),
);
export const linearFromSource = { engine, engineVersion: LINEAR_ENGINE_VERSION };

parts.useLinearEngine(linearFromSource);
