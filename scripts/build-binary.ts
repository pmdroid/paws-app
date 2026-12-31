import { mkdirSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { buildPluginPackage, packPluginPackage } from "../src/plugin-packages/build";
import { MOVED_PLUGINS } from "../src/plugins/shipped";
const root = resolve(import.meta.dir, "..");
const run = async (args: string[]) => {
  const child = Bun.spawn([process.execPath, ...args], {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (await child.exited) throw new Error(`Failed: ${args.join(" ")}`);
};
await run(["run", "build:dashboard"]);
const files = ["package.json", "src/first-run/client.js", "deploy/linux/install.sh"];
function collect(dir: string) {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) collect(path);
    else files.push(path);
  }
}
collect("src/dashboard/dist");
collect("src/db/drizzle-pg");
for (const name of ["pglite.wasm", "initdb.wasm", "pglite.data", "citext.tar.gz"])
  files.push(`node_modules/@electric-sql/pglite/dist/${name}`);
mkdirSync(join(root, "dist"), { recursive: true });
const entry = join(root, "dist", "binary-entry.ts");
const packs: string[] = [];
const archives: string[] = [];
for (const plugin of MOVED_PLUGINS) {
  if (plugin.release) continue;
  const slug = plugin.package.slice("@pmdroid/paws-plugin-".length);
  const folder = join(root, "packages", "plugin-" + slug);
  const dist = join(root, "dist", "plugin-packs", slug);
  await buildPluginPackage(folder, dist);
  const { manifest, path } = await packPluginPackage(folder, dist);
  if (
    manifest.package !== plugin.package ||
    manifest.kind !== plugin.kind ||
    manifest.id !== plugin.id
  )
    throw new Error("Unexpected plugin in " + folder);
  packs.push(
    `${JSON.stringify(plugin.package)}: {version:${JSON.stringify(manifest.version)},path:a${files.length + archives.length}}`,
  );
  archives.push(relative(root, path));
}
const imports = [...files, ...archives].map(
  (file, i) =>
    `import a${i} from ${JSON.stringify(relative(join(root, "dist"), join(root, file)).replace(/^(?!\.)/, "./"))} with { type: "file" };`,
);
writeFileSync(
  entry,
  `${imports.join("\n")}\nglobalThis.pawsEmbeddedPlugins = {${packs.join(",")}};\nglobalThis.pawsEmbeddedAssets = {${files.map((file, i) => `${JSON.stringify(file)}: a${i}`).join(",")}};\nif (process.argv[2] === "__ask-team-mcp") { await import("../src/acp/ask-team-mcp.ts"); } else if (process.argv[2] === "__process-anchor") { process.argv.splice(2, 1); await import("../src/process/process-anchor.ts"); } else if (process.argv[2] === "__plugin-host") { await import("../src/plugin-packages/extension-child.ts"); } else { await import("../src/index.ts"); }\n`,
);
const version =
  process.env["PAWS_VERSION"] ??
  Bun.spawnSync(["git", "rev-parse", "--short=12", "HEAD"]).stdout.toString().trim();
try {
  for (const arch of process.argv.slice(2).length ? process.argv.slice(2) : ["x64", "arm64"])
    await run([
      "build",
      "--compile",
      `--target=bun-linux-${arch}`,
      "--define",
      `PAWS_VERSION=${JSON.stringify(version)}`,
      entry,
      "--outfile",
      `dist/paws-${arch}`,
    ]);
} finally {
  rmSync(entry);
}
