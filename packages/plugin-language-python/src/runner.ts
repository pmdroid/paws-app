import { pytest } from "./pytest";
import type { LanguageRunner } from "../../../src/plugins/api";
import { language } from "./descriptor";
export const runner: LanguageRunner = {
  language,
  tools(root) {
    const marker = language.manifests.find((file) => root.has(file)) ?? language.extensions[0];
    return [{ binary: "python3", name: "python", version: "3.12", marker }];
  },
  selectors(services) {
    const { pytestTestAdapter, pytestExecError } = pytest(services);
    return { pytest: { adapter: pytestTestAdapter, validate: pytestExecError } };
  },
};
