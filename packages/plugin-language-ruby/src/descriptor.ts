import type { LanguageDescriptor } from "../../../src/plugins/api";
export const language = {
  id: "ruby",
  api: 1,
  version: "0.1.0",
  manifests: ["Gemfile"],
  extensions: [".rb"],
  selectors: [],
} as const satisfies LanguageDescriptor;
