import { expect } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runPluginCli } from "../src/plugin-packages";
import type { ConnectedApp } from "../src/plugins";

/* Why: The package's build, checked the way its author does it. */
export async function packagedPlugin(name: string): Promise<{ default: unknown }> {
  const source = join(import.meta.dir, `../packages/plugin-${name}`);
  for (const op of ["build", "check"]) expect(await runPluginCli([op, source], () => {})).toBe(0);
  return import(pathToFileURL(join(source, "dist/plugin.js")).href);
}

export async function packagedHoot(): Promise<ConnectedApp> {
  const plugin = (await packagedPlugin("hoot")) as { default: () => ConnectedApp };
  return plugin.default();
}
