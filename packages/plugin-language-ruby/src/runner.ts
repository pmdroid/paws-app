import type { LanguageRunner } from "../../../src/plugins/api";
import { language } from "./descriptor";
export const runner: LanguageRunner = {
  language,
  tools(root) {
    const marker = language.manifests.find((file) => root.has(file)) ?? language.extensions[0];
    return [{ binary: "ruby", name: "ruby", version: "3.3", marker }];
  },
  selectors: () => ({}),
};
