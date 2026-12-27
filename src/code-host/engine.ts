import type { gitHub } from "../../packages/plugin-github/src";
import { GITHUB_ENGINE_VERSION } from "../../packages/plugin-github/src/engine-version";

export type CodeHostEngine = typeof gitHub;

const PARTS: Readonly<Record<keyof CodeHostEngine, true>> = {
  plugin: true,
  connect: true,
  setup: true,
  issues: true,
  delivery: true,
};

/* Security: Paws ships no code host, so what it uses comes from the installed package. One that lacks a part or was made for another Paws never runs, so a merge can't fail halfway. */
export function codeHostEngineOf(plugin: object): CodeHostEngine | null {
  const { engine, engineVersion } = plugin as {
    engine?: Record<string, unknown>;
    engineVersion?: unknown;
  };
  if (engineVersion !== GITHUB_ENGINE_VERSION) return null;
  return Object.keys(PARTS).every((name) => typeof engine?.[name] === "function")
    ? (engine as CodeHostEngine)
    : null;
}
