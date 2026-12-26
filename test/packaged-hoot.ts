import { expect } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runPluginCli } from "../src/plugin-packages";
import type { ConnectedApp } from "../src/plugins";

export async function packagedHoot(): Promise<ConnectedApp> {
  const source = join(import.meta.dir, "../packages/plugin-hoot");
  for (const op of ["build", "check"]) expect(await runPluginCli([op, source], () => {})).toBe(0);
  const plugin: { default: () => ConnectedApp } = await import(
    pathToFileURL(join(source, "dist/plugin.js")).href
  );
  return plugin.default();
}
