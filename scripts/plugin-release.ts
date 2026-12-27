import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  createNpmRegistry,
  NPM_REGISTRY_URL,
  type NpmRegistry,
  type RegistryFetch,
} from "../src/agent-catalog";
import { packPluginPackage, runPluginCli } from "../src/plugin-packages";
import { MOVED_PLUGINS } from "../src/plugins";

const ROOT = resolve(import.meta.dir, "..");
const PREFIX = "@pmdroid/paws-plugin-";

/* Why: Paws installs only the packages in this list in place of its own copy, and no code host yet. */
const FOLDERS: ReadonlyMap<string, string> = new Map(
  MOVED_PLUGINS.filter(({ kind }) => kind !== "code-host").map((plugin) => {
    const name = plugin.package.slice(PREFIX.length);
    return [name, join(ROOT, "packages", `plugin-${name}`)];
  }),
);

export interface PluginReleaseOptions {
  folders?: ReadonlyMap<string, string>;
  registry?: NpmRegistry;
  fetch?: RegistryFetch;
  print?: (text: string) => void;
}

const integrityOf = (bytes: Uint8Array) =>
  `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

function options(names: readonly string[], given: PluginReleaseOptions) {
  const folders = given.folders ?? FOLDERS;
  const known = [...folders.keys()].sort();
  const unknown = names.filter((name) => !folders.has(name));
  if (unknown.length)
    throw new Error(`Can't publish ${unknown.join(", ")}. Choose from: ${known.join(", ")}.`);
  return {
    folders: (names.length ? [...new Set(names)] : known).map((name) => folders.get(name)!),
    registry: given.registry ?? createNpmRegistry(),
    request: given.fetch ?? ((url: string, init: RequestInit) => fetch(url, init)),
    print: given.print ?? console.log,
  };
}

async function published(registry: NpmRegistry, id: string, version: string) {
  const found = await registry.fetchPackage(id, null);
  return found.status === "ok" ? (found.versions[version] ?? null) : null;
}

/* Invariant: Never publishes. It returns the archives whose version isn't on npm yet. */
export async function preparePlugins(names: readonly string[], given: PluginReleaseOptions = {}) {
  const { folders, registry, print } = options(names, given);
  const waiting: string[] = [];
  for (const folder of folders) {
    for (const command of ["build", "check"])
      if ((await runPluginCli([command, folder], () => {})) !== 0)
        throw new Error(`${folder} didn't pass "paws plugin ${command}".`);
    const { path, archive, manifest } = await packPluginPackage(folder);
    const { package: id, version } = manifest;
    print(`${id} ${version}, ${Math.ceil(archive.byteLength / 1024)} KB: ${path}`);
    const listed = await published(registry, id, version);
    if (!listed) waiting.push(path);
    else if (listed.integrity === integrityOf(archive))
      print(`${id} ${version} is already on npm.`);
    else print(`${id} ${version} is on npm with other content. Give this change a new version.`);
  }
  return waiting;
}

/* Security: Paws installs only the version and checksum it lists, so they come from the file npm serves, not from what was meant to be published. */
export async function verifyPlugins(names: readonly string[], given: PluginReleaseOptions = {}) {
  const { folders, registry, request, print } = options(names, given);
  let complete = true;
  for (const folder of folders) {
    const { name: id, version } = (await Bun.file(join(folder, "package.json")).json()) as {
      name: string;
      version: string;
    };
    const archive = join(folder, "dist", `${id.replace("@", "").replace("/", "-")}-${version}.tgz`);
    if (!existsSync(archive))
      throw new Error(`${id} ${version} isn't packed here. Pack it from the published commit.`);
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
    const integrity = integrityOf(new Uint8Array(await response.arrayBuffer()));
    const packed = integrityOf(await Bun.file(archive).bytes());
    if (listed.integrity !== integrity || packed !== integrity) {
      print(`WRONG   ${id} ${version} on npm isn't the package that was packed here.`);
      complete = false;
      continue;
    }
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
    if (command === "prepare") {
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
      console.error(
        "usage: bun run plugin:prepare [plugin…]\n       bun run plugin:verify [plugin…]",
      );
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
