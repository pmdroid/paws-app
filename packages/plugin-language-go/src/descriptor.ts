import type { LanguageDescriptor } from "../../../src/plugins/api";
export const language = {
  id: "go",
  api: 1,
  version: "0.1.0",
  manifests: ["go.mod", "go.work"],
  extensions: [".go"],
  selectors: [{ id: "go" }],
} as const satisfies LanguageDescriptor;
