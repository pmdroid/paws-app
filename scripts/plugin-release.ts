import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  createNpmRegistry,
  NPM_REGISTRY_URL,
  type NpmRegistry,
  type RegistryFetch,
} from "../src/agent-catalog";
import {
  PLUGIN_MANIFEST,
  runPluginCli,
  unpackPluginArchive,
  verifyPluginPackage,
} from "../src/plugin-packages";

const ROOT = resolve(import.meta.dir, "..");
const USAGE =
  "usage: bun run plugin:release <pack|verify> [plugin…]\n       bun run plugin:prepare [plugin…]";

/* Why: Paws can't install a code host from npm yet, so the GitHub package isn't published. */
const UNPUBLISHED = ["github"];

export interface PluginReleaseOptions {
  packages?: string;
  output?: string;
  registry?: NpmRegistry;
  fetch?: RegistryFetch;
  print?: (text: string) => void;
}

const integrityOf = (bytes: Uint8Array) =>
  `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

/* Why: The code of every plugin has a folder in packages/, but only one with an entry can be built for npm. */
function hasEntry(folder: string) {
  const file = join(folder, "package.json");
  if (!existsSync(file)) return false;
  const { paws } = JSON.parse(readFileSync(file, "utf8")) as { paws?: { entry?: string } };
  return paws?.entry !== undefined;
}

function chosen(names: readonly string[], packages: string) {
  const known = readdirSync(packages)
    .flatMap((folder) => /^plugin-(.+)$/.exec(folder)?.[1] ?? [])
    .filter((name) => !UNPUBLISHED.includes(name) && hasEntry(join(packages, `plugin-${name}`)))
    .sort();
  const unknown = names.filter((name) => !known.includes(name));
  if (unknown.length)
    throw new Error(`Can't publish ${unknown.join(", ")}. Choose from: ${known.join(", ")}.`);
  return names.length ? [...new Set(names)] : known;
}

async function describe(name: string, packages: string, output: string) {
  const folder = join(packages, `plugin-${name}`);
  const { name: id, version } = (await Bun.file(join(folder, "package.json")).json()) as {
    name: string;
    version: string;
  };
  const file = `${id.replace("@", "").replace("/", "-")}-${version}.tgz`;
  return { folder, id, version, archive: join(output, file) };
}

async function published(registry: NpmRegistry, id: string, version: string) {
  const found = await registry.fetchPackage(id, null);
  return found.status === "ok" ? (found.versions[version] ?? null) : null;
}

function readArchive(bytes: Uint8Array, id: string, version: string) {
  const files = unpackPluginArchive(bytes);
  const manifest = files.get(PLUGIN_MANIFEST);
  const code = files.get("plugin.js");
  if (!manifest || !code) throw new Error(`${id} has no plugin in its archive.`);
  const plugin = verifyPluginPackage(manifest, code);
  if (plugin.manifest.package !== id || plugin.manifest.version !== version)
    throw new Error(`The archive of ${id} ${version} names another package or version.`);
}

function options(given: PluginReleaseOptions) {
  return {
    packages: given.packages ?? join(ROOT, "packages"),
    output: given.output ?? join(ROOT, "out/plugin-packages"),
    registry: given.registry ?? createNpmRegistry(),
    request: given.fetch ?? ((url: string, init: RequestInit) => fetch(url, init)),
    print: given.print ?? console.log,
  };
}

/* Invariant: Never publishes. Every archive is built, checked and read back the way Paws reads it. */
export async function packPlugins(names: readonly string[], given: PluginReleaseOptions = {}) {
  const { packages, output, print } = options(given);
  const archives: string[] = [];
  for (const name of chosen(names, packages)) {
    const { folder, id, version, archive } = await describe(name, packages, output);
    for (const command of ["build", "check"])
      if ((await runPluginCli([command, folder], () => {})) !== 0)
        throw new Error(`${id} ${version} didn't pass "paws plugin ${command}".`);
    mkdirSync(output, { recursive: true });
    const packed = Bun.spawnSync(
      [process.execPath, "pm", "pack", "--quiet", "--ignore-scripts", "--destination", output],
      { cwd: join(folder, "dist"), stdout: "pipe", stderr: "pipe" },
    );
    if (packed.exitCode !== 0) throw new Error(`${id} wasn't packed: ${packed.stderr.toString()}`);
    const bytes = await Bun.file(archive).bytes();
    readArchive(bytes, id, version);
    archives.push(archive);
    print(`${id} ${version}, ${Math.ceil(bytes.byteLength / 1024)} KB: ${archive}`);
  }
  return archives;
}

/* Invariant: Never publishes. It returns the archives whose version isn't on npm yet. */
export async function preparePlugins(names: readonly string[], given: PluginReleaseOptions = {}) {
  const { packages, output, registry, print } = options(given);
  const archives = await packPlugins(names, given);
  const waiting: string[] = [];
  for (const name of chosen(names, packages)) {
    const { id, version, archive } = await describe(name, packages, output);
    const listed = await published(registry, id, version);
    if (!listed) waiting.push(archive);
    else if (listed.integrity === integrityOf(await Bun.file(archive).bytes()))
      print(`${id} ${version} is already on npm.`);
    else print(`${id} ${version} is on npm with other content. Give this change a new version.`);
  }
  return archives.filter((archive) => waiting.includes(archive));
}

/* Security: Paws installs only the version and checksum it lists, so they come from the file npm serves, not from what was meant to be published. */
export async function verifyPlugins(names: readonly string[], given: PluginReleaseOptions = {}) {
  const { packages, output, registry, request, print } = options(given);
  let complete = true;
  for (const name of chosen(names, packages)) {
    const { id, version, archive } = await describe(name, packages, output);
    if (!existsSync(archive))
      throw new Error(
        `${id} ${version} isn't packed here. Run "pack" on the published commit first.`,
      );
    const listed = await published(registry, id, version);
    if (!listed) {
      print(`MISSING ${id} ${version} isn't on npm.`);
      complete = false;
      continue;
    }
    const response = await request(
      `${NPM_REGISTRY_URL}/${id}/-/${id.slice(id.indexOf("/") + 1)}-${version}.tgz`,
      { redirect: "error", signal: AbortSignal.timeout(60_000) },
    );
    if (!response.ok) throw new Error(`npm answered ${response.status} for ${id} ${version}.`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const integrity = integrityOf(bytes);
    const packed = integrityOf(await Bun.file(archive).bytes());
    if (listed.integrity !== integrity || packed !== integrity) {
      print(`WRONG   ${id} ${version} on npm isn't the package that was packed here.`);
      complete = false;
      continue;
    }
    readArchive(bytes, id, version);
    print(`ok      ${id} ${version}`);
    print(`        release: { version: "${version}", integrity: "${integrity}" }`);
  }
  return complete;
}

function run(...command: string[]) {
  const done = Bun.spawnSync(command, { cwd: ROOT, stdout: "pipe", stderr: "inherit" });
  if (done.exitCode !== 0) throw new Error(`"${command.join(" ")}" failed.`);
  return done.stdout.toString().trim();
}

/* Why: A published version can't be replaced, so it comes from main only. The package script installs the locked libraries first, in a process of its own, because Bun remembers the folders it has read. */
function requireMain() {
  if (run("git", "status", "--porcelain")) throw new Error("This checkout has changes.");
  run("git", "fetch", "--quiet", "origin", "main");
  if (run("git", "rev-parse", "HEAD") !== run("git", "rev-parse", "FETCH_HEAD"))
    throw new Error('This checkout isn\'t the newest main. Run "git pull" on main first.');
}

if (import.meta.main) {
  const [command, ...names] = process.argv.slice(2);
  try {
    if (command === "pack") await packPlugins(names);
    else if (command === "prepare") {
      requireMain();
      const archives = await preparePlugins(names);
      if (archives.length)
        console.log(
          `\nThese aren't on npm yet. Try each command with --dry-run first:\n\n${archives
            .map((archive) => `npm publish "${archive}" --access public`)
            .join("\n")}`,
        );
    } else if (command === "verify") process.exitCode = (await verifyPlugins(names)) ? 0 : 1;
    else {
      console.error(USAGE);
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
