import type { LanguageDescriptor } from "../../../src/plugins/api";
export const language = {
  id: "rust",
  api: 1,
  version: "0.1.0",
  manifests: ["Cargo.toml"],
  extensions: [".rs"],
  selectors: [{ id: "cargo" }, { id: "nextest" }],
} as const satisfies LanguageDescriptor;
