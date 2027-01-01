import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { insertPluginPackageSteps, type Db, type pgSchema } from "../src/db";
import { runPluginCli } from "../src/plugin-packages";
import type { ConnectedApp } from "../src/plugins";

/* Why: The package's build, checked the way its author does it. */
export async function packagedPlugin(name: string): Promise<{ default: unknown }> {
  const source = join(import.meta.dir, `../packages/plugin-${name}`);
  const said: string[] = [];
  for (const op of ["build", "check"])
    if ((await runPluginCli([op, source], (line) => said.push(line))) !== 0)
      throw new Error(`plugin-${name} can't be packaged: ${said.join("\n")}`);
  return import(pathToFileURL(join(source, "dist/plugin.js")).href);
}

/* Why: Stores the package's build the way an installation does, without npm. */
export async function installPackagedPlugin(db: Db, name: string, installedAt = 0) {
  await packagedPlugin(name);
  const dist = join(import.meta.dir, `../packages/plugin-${name}/dist`);
  const manifest = await Bun.file(join(dist, "paws-plugin.json")).json();
  await storePlugin(db, manifest, await Bun.file(join(dist, "plugin.js")).bytes(), installedAt);
}

export function packagedPluginVersion(name: string): string {
  const manifest = join(import.meta.dir, `../packages/plugin-${name}/package.json`);
  return (JSON.parse(readFileSync(manifest, "utf8")) as { version: string }).version;
}

export async function storePlugin(
  db: Db,
  manifest: Record<"package" | "version" | "id" | "sha256", string> & {
    kind: pgSchema.PluginPackageKind;
  },
  code: Uint8Array<ArrayBuffer>,
  installedAt = 0,
) {
  await db.run((q) =>
    insertPluginPackageSteps(q, {
      package: manifest.package,
      version: manifest.version,
      kind: manifest.kind,
      pluginId: manifest.id,
      manifest,
      integrity: "sha512-test",
      sha256: manifest.sha256,
      code,
      installedBy: "owner",
      installedAt,
    }),
  );
}

export async function packagedHoot(): Promise<ConnectedApp> {
  const plugin = (await packagedPlugin("hoot")) as { default: () => ConnectedApp };
  return plugin.default();
}

export type Entry = { path: string; body?: string | Uint8Array; type?: string };
export function archive(entries: readonly Entry[]): Buffer {
  const blocks = entries.flatMap(({ path, body = "", type = "0" }) => {
    const bytes = Buffer.from(body);
    const header = Buffer.alloc(512);
    header.write(path, 0);
    header.write("0000644\0", 100);
    header.write(`${bytes.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write(type, 156);
    header.write("ustar\0", 257);
    return [header, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)];
  });
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}
