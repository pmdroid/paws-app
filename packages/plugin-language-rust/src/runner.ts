import { rust } from "./cargo";
export { rust, type CargoMetadata } from "./cargo";
import type { LanguageRunner } from "../../../src/plugins/api";
import { language } from "./descriptor";
export const runner: LanguageRunner = {
  language,
  tools(root) {
    const marker = language.manifests.find((file) => root.has(file)) ?? language.extensions[0];
    return [{ binary: "cargo", name: "rust", version: "stable", marker }];
  },
  selectors(services) {
    const { cargoExecError, cargoAdapter } = rust(services);
    return Object.fromEntries(
      language.selectors.map(({ id }) => [
        id,
        {
          adapter: cargoAdapter(id),
          validate: (exec: readonly string[]) => cargoExecError(id, exec),
        },
      ]),
    );
  },
};
