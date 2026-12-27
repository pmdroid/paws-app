import { LINEAR_ENGINE_VERSION, linearEngine } from "./linear/engine";
import { createLinearSource } from "./linear/source";

export default function plugin() {
  return Object.freeze({
    ...createLinearSource({}),
    engine: linearEngine,
    engineVersion: LINEAR_ENGINE_VERSION,
  });
}
