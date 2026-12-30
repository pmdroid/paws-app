import type { LanguageDescriptor } from "../../../src/plugins/api";
export const language = {
  id: "python",
  api: 1,
  version: "0.1.0",
  manifests: ["pyproject.toml", "setup.py", "requirements.txt", "Pipfile"],
  extensions: [".py"],
  selectors: [{ id: "pytest", ciOnly: true, packageRoots: true }],
} as const satisfies LanguageDescriptor;
