import { go } from "./go";
export { parseGoJson } from "./go-json";
import type { LanguageRunner } from "../../../src/plugins/api";
import { language } from "./descriptor";
export const runner: LanguageRunner = {
  language,
  tools(root) {
    const marker = language.manifests.find((file) => root.has(file)) ?? language.extensions[0];
    return [{ binary: "go", name: "go", version: "latest", marker }];
  },
  selectors(services) {
    const { goTestAdapter, goExecError } = go(services);
    return { go: { adapter: goTestAdapter, validate: goExecError } };
  },
};
