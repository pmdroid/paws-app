import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";
import type { BunPlugin } from "bun";
import { z } from "zod";
import { PLUGIN_API_VERSION, type Extension, type PluginDefinition } from "../plugins";
import { readPluginArchive, writePluginArchive } from "./archive";
import { partsOfExtension } from "./extension-parts";
import { bundledLicenses, PLUGIN_LICENSES } from "./licenses";
import { startExtension, startPlugin } from "./load";
import {
  exactVersion,
  MAX_PLUGIN_BYTES,
  packageName,
  parsePluginManifest,
  PLUGIN_MANIFEST,
  pluginLabel,
  PluginPackageError,
  problems,
  refuseReserved,
  sha256,
  type PluginManifest,
} from "./manifest";

const inside = z.string().min(1).max(200);
const Source = z.object({
  name: packageName,
  version: exactVersion,
  description: z.string().max(500).optional(),
  license: z.string().max(100).optional(),
  paws: z.strictObject({
    label: pluginLabel,
    entry: inside,
    /* Invariant: The author's fixture for the shared contract. It never goes into the package. */
    contract: inside.optional(),
  }),
});

export async function readPluginSource(folder: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(folder, "package.json"), "utf8"));
  } catch (error) {
    throw new PluginPackageError("The folder has no readable package.json.", { cause: error });
  }
  const parsed = Source.safeParse(raw);
  if (!parsed.success)
    throw new PluginPackageError(`package.json is invalid: ${problems(parsed.error)}.`);
  const path = (name: string) => {
    const full = resolve(folder, name);
    const from = relative(resolve(folder), full);
    if (from === "" || from.startsWith("..") || isAbsolute(from))
      throw new PluginPackageError(`${name} is outside the plugin folder.`);
    return full;
  };
  const { paws, ...info } = parsed.data;
  return {
    ...info,
    label: paws.label,
    entry: path(paws.entry),
    contract: paws.contract === undefined ? null : path(paws.contract),
  };
}

const WASM_READ =
  /const path = require\('path'\)\.join\(__dirname, '[^']+_bg\.wasm'\);\s*const bytes = require\('fs'\)\.readFileSync\(path\);/;

/* Why: wasm-bindgen's Node.js output reads its WebAssembly file from its own folder, which an installed plugin doesn't have. The compressed bytes go into the bundle instead. Quality 5 takes a fraction of a second for a 15 MB file, and the best quality half a minute for a sixth less. */
const inlineWasm: BunPlugin = {
  name: "inline-wasm",
  setup(build) {
    build.onLoad({ filter: /\.js$/ }, async ({ path }) => {
      const wasm = Bun.file(path.replace(/\.js$/, "_bg.wasm"));
      if (!(await wasm.exists())) return undefined;
      const source = await readFile(path, "utf8");
      if (!WASM_READ.test(source)) return undefined;
      const packed = brotliCompressSync(await wasm.bytes(), {
        params: { [constants.BROTLI_PARAM_QUALITY]: 5 },
      }).toString("base64");
      const bytes = `require("node:zlib").brotliDecompressSync(Buffer.from("${packed}", "base64"))`;
      return { contents: source.replace(WASM_READ, () => `const bytes = ${bytes};`), loader: "js" };
    });
  },
};

async function bundle(entry: string) {
  const result = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    format: "esm",
    minify: true,
    // Why: A bundled CommonJS library would otherwise carry the build machine's folder into the package.
    define: { __dirname: '"/"', __filename: '"/index.js"' },
    metafile: true,
    plugins: [inlineWasm],
    throw: false,
  });
  const [output, ...more] = result.outputs;
  if (!result.success || !output)
    throw new PluginPackageError(
      `The plugin can't be built.\n${result.logs.map(String).join("\n")}`,
    );
  if (more.length)
    throw new PluginPackageError("The plugin must build into one file. Bundle its assets as text.");
  const code = new Uint8Array(await output.arrayBuffer());
  if (code.byteLength > MAX_PLUGIN_BYTES)
    throw new PluginPackageError("The built plugin is larger than 10 MB.");
  if (!result.metafile) throw new PluginPackageError("The build doesn't say what it bundled.");
  const inputs = Object.values(result.metafile.outputs).flatMap((file) => Object.keys(file.inputs));
  return { code, licenses: await bundledLicenses(inputs) };
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/* Invariant: Writes a package to `dist` that can be published as it is: no scripts, no dependencies. The same source gives the same bytes. */
export async function buildPluginPackage(folder: string, output = join(folder, "dist")) {
  const source = await readPluginSource(folder);
  const { code, licenses } = await bundle(source.entry);
  const scratch = await mkdtemp(join(tmpdir(), "paws-plugin-build-"));
  let manifest: PluginManifest;
  try {
    const built = join(scratch, "plugin.js");
    await writeFile(built, code);
    // Why: Only the code says of which kind it is, and it says so in a process of its own first.
    const extension = await startExtension({ name: source.name, code });
    extension?.retire();
    const plugin = extension?.plugin ?? (await startPlugin(built));
    const definition: PluginDefinition = plugin.definition;
    refuseReserved(definition.kind, definition.name, source.name);
    if (definition.implementationVersion !== source.version)
      throw new PluginPackageError(
        `package.json has version ${source.version}, but the plugin says ${definition.implementationVersion}.`,
      );
    manifest = parsePluginManifest(
      Buffer.from(
        json({
          format: 1,
          package: source.name,
          version: source.version,
          id: definition.name,
          kind: definition.kind,
          label: source.label,
          apiVersion: PLUGIN_API_VERSION,
          needs: [...definition.needs].sort(),
          ...(definition.kind === "extension" && definition.configSchema !== undefined
            ? { check: { configSchema: definition.configSchema } }
            : {}),
          ...(definition.kind === "extension" ? partsOfExtension(plugin as Extension) : {}),
          ...(definition.tools ? { tools: definition.tools } : {}),
          ...(definition.settings ? { settings: definition.settings } : {}),
          ...(definition.hosts?.length ? { hosts: definition.hosts } : {}),
          ...(definition.worksWith ? { worksWith: definition.worksWith } : {}),
          entry: "plugin.js",
          sha256: sha256(code),
        }),
      ),
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  await mkdir(output, { recursive: true });
  await writeFile(join(output, "plugin.js"), code);
  await writeFile(join(output, PLUGIN_MANIFEST), json(manifest));
  if (licenses === null) await rm(join(output, PLUGIN_LICENSES), { force: true });
  else await writeFile(join(output, PLUGIN_LICENSES), licenses);
  await writeFile(
    join(output, "package.json"),
    json({
      name: source.name,
      version: source.version,
      ...(source.description === undefined ? {} : { description: source.description }),
      ...(source.license === undefined ? {} : { license: source.license }),
      type: "module",
      files: ["plugin.js", PLUGIN_MANIFEST, ...(licenses === null ? [] : [PLUGIN_LICENSES])],
    }),
  );
  return { folder: output, manifest, bytes: code.byteLength };
}

/* Invariant: Packs the files that npm would publish from `dist`, and reads the archive back the way Paws does. */
export async function packPluginPackage(folder: string, dist = join(folder, "dist")) {
  const { files } = z
    .object({ files: z.array(z.string()) })
    .parse(JSON.parse(await readFile(join(dist, "package.json"), "utf8")));
  const contents = new Map<string, Uint8Array>();
  for (const name of ["package.json", ...files])
    contents.set(name, await readFile(join(dist, name)));
  const archive = writePluginArchive(contents);
  const { manifest } = readPluginArchive(archive);
  const name = manifest.package.replace("@", "").replace("/", "-");
  const path = join(dist, `${name}-${manifest.version}.tgz`);
  await writeFile(path, archive);
  return { path, archive, manifest };
}
