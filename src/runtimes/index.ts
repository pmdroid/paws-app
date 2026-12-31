export { parseRuntimeFiles, RUNTIME_FILES, type Runtime, type RuntimeList } from "./parse";

import { parseRuntimeFiles, type RuntimeList } from "./parse";

export function runtimeList(
  load: { ok: true; files: ReadonlyMap<string, Uint8Array> } | { ok: false; message: string },
): RuntimeList {
  if (load.ok) return parseRuntimeFiles(load.files);
  return {
    runtimes: [],
    notices: [`Paws could not read the repository's runtime list: ${load.message}.`],
  };
}
