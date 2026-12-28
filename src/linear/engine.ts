import type { LinearEngine } from "../../packages/plugin-linear/src/linear/engine";
import { LINEAR_ENGINE_VERSION } from "../../packages/plugin-linear/src/linear/engine-version";

let current: LinearEngine | null = null;

/* Invariant: Set once when Paws starts, to the installed Linear package or to null without one. Paws ships none of its own. */
export function useLinearEngine(installed: object | null): void {
  current = installed && linearEngineOf(installed);
}
export const hasLinearEngine = (): boolean => current !== null;

/* Security: A package that lacks a part or was made for another Paws never runs. */
export function linearEngineOf(plugin: object): LinearEngine | null {
  const { engine, engineVersion } = plugin as {
    engine?: Record<string, unknown>;
    engineVersion?: unknown;
  };
  if (
    engineVersion !== LINEAR_ENGINE_VERSION ||
    typeof engine?.["createLinearSource"] !== "function"
  )
    return null;
  return engine as LinearEngine;
}

export const createLinearSource: LinearEngine["createLinearSource"] = (options) => {
  if (current === null) throw new Error("This Paws has no Linear plugin.");
  return current.createLinearSource(options);
};
