import type { LanguageDescriptor } from "../../../src/plugins/api";
export const language = {
  id: "javascript",
  api: 1,
  version: "0.1.0",
  manifests: [
    "package.json",
    "bun.lock",
    "bun.lockb",
    "tsconfig.json",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
  ],
  extensions: [".js", ".ts", ".jsx", ".tsx", ".cjs", ".mjs", ".cts", ".mts"],
  selectors: [
    { id: "bun", ciOnly: true, direct: true },
    { id: "vitest", ciOnly: true, direct: true },
    { id: "jest", ciOnly: true, direct: true },
  ],
} as const satisfies LanguageDescriptor;
