import { LINEAR_ENGINE_VERSION } from "../packages/plugin-linear/src/linear/engine-version";
import type { LinearEngine } from "../packages/plugin-linear/src/linear/engine";
import { useLinearEngine } from "../src/linear/engine";

/* Why: Paws ships no Linear, so tests run it from the package's source. It loads only when a test calls it. */
const engine: LinearEngine = {
  createLinearSource(options) {
    return require("../packages/plugin-linear/src/linear/engine").linearEngine.createLinearSource(
      options,
    );
  },
};
export const linearFromSource = { engine, engineVersion: LINEAR_ENGINE_VERSION };

useLinearEngine(linearFromSource);
