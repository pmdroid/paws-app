import { AsyncLocalStorage } from "node:async_hooks";
import {
  languageRunners,
  type LanguageMatch,
  type LanguageSelector,
  type LanguageServices,
} from "../../plugins";
import { git, spawnArgv } from "../run/exec";
import { pathMatches, anyPathMatches } from "../evaluate/paths";
import { pathsMatch } from "../policy/paths";
import { excludeCiOnly } from "./ci-only";
import type { TestSelect } from "../types";
import type { TestAdapter } from "./types";

export const services: LanguageServices = {
  pathMatches,
  anyPathMatches,
  pathsMatch,
  excludeCiOnly,
  git,
  spawnArgv,
};
const selectors = new Map<string, LanguageSelector>();
export const selectorCapabilities = new Map(
  languageRunners.flatMap(({ language }) =>
    language.selectors.map((selector) => [selector.id, selector] as const),
  ),
);
for (const runner of languageRunners) {
  const registered = runner.selectors(services);
  for (const { id } of runner.language.selectors) {
    const selector = registered[id];
    if (!selector || selectors.has(id))
      throw new Error("Missing or conflicting test selector " + id);
    selectors.set(id, selector);
  }
}
function selectorFor(id: TestSelect["runner"]) {
  const selector = selectors.get(id);
  if (!selector) throw new Error("No test selector for " + id);
  return selector;
}
export function adapterFor(id: TestSelect["runner"]): TestAdapter {
  return selectorFor(id).adapter;
}
export function selectExecError(id: TestSelect["runner"], exec: readonly string[]) {
  return selectorFor(id).validate(exec);
}
const activated = new AsyncLocalStorage<readonly LanguageMatch[]>();
export function withLanguageSelection<T>(matches: readonly LanguageMatch[], work: () => T): T {
  return activated.run(matches, work);
}
export function selectionUnavailable(id: TestSelect["runner"], dir?: string) {
  const available = activated.getStore();
  if (!available) return;
  const owner = languageRunners.find(({ language }) =>
    language.selectors.some((selector) => selector.id === id),
  )?.language;
  const found = available.find(
    (match) => match.id === owner?.id && match.version === owner.version,
  );
  if (
    found?.roots.some(
      (root) =>
        !dir || !root || dir === root || dir.startsWith(root + "/") || root.startsWith(dir + "/"),
    )
  )
    return;
  return "No active compatible language plugin for " + id + ". Running the full suite.";
}
