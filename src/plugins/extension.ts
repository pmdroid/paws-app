import type { Extension, ExtensionNeed } from "./extension-api";

/* Why: Takes the needs from the definition, so using something that the plugin didn't declare is a type error. */
export const extension = <const N extends readonly ExtensionNeed[]>(
  parts: Extension<N>,
): Extension<N> => Object.freeze(parts);
