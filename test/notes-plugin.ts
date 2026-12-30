import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "../src/db";
import { runPluginCli } from "../src/plugin-packages";
import { storePlugin } from "./packaged-plugin";

type Manifest = Parameters<typeof storePlugin>[1] & Record<string, unknown>;
let built: Promise<{ manifest: Manifest; code: Uint8Array<ArrayBuffer> }> | undefined;

/* Why: The sample extension with every part, built the way its author does it. One build serves the whole test file. */
export function notesPlugin() {
  return (built ??= (async () => {
    const out = mkdtempSync(join(tmpdir(), "paws-notes-"));
    const said: string[] = [];
    const say = (line: string) => void said.push(line);
    const source = join(import.meta.dir, "fixtures/plugin-notes");
    if ((await runPluginCli(["pack", "--out", out, source], say, say)) !== 0)
      throw new Error(`The sample extension can't be built: ${said.join("\n")}`);
    return {
      manifest: (await Bun.file(join(out, "paws-plugin.json")).json()) as Manifest,
      code: await Bun.file(join(out, "plugin.js")).bytes(),
    };
  })());
}

export async function installNotes(db: Db, installedAt = 0) {
  const { manifest, code } = await notesPlugin();
  await storePlugin(db, manifest, code, installedAt);
}
