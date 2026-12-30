import { definePlugin, PLUGIN_API_VERSION, type LanguagePlugin } from "../../../src/plugins/api";
import { language } from "./descriptor";
export default function plugin(): LanguagePlugin {
  return {
    definition: definePlugin({
      kind: "language",
      name: language.id,
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: language.version,
      needs: [],
    }),
    language,
  };
}
