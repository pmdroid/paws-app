import { linearEngine } from "./linear/engine";
import { LINEAR_ENGINE_VERSION } from "./linear/engine-version";
import { createLinearSource } from "./linear/source";

export default function plugin() {
  return Object.freeze({
    ...createLinearSource({}),
    engine: linearEngine,
    engineVersion: LINEAR_ENGINE_VERSION,
  });
}
