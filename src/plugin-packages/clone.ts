import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compiled } from "../assets";
import { journalCaught } from "../journal";
import { readPluginSource } from "./build";
import { PluginPackageError } from "./manifest";

const PREFIX = "@pmdroid/paws-plugin-";

/* Invariant: First-party packages are built from the same revision as the running Paws. */
export type PluginClone = Readonly<{
  version(name: string): Promise<string | null>;
  pack(name: string): Promise<Uint8Array>;
}>;

export function createPluginClone(
  options: { root?: string | null; timeoutMs?: number; shutdown?: AbortSignal } = {},
): PluginClone {
  // Security: Read only the archives in the running executable. The extracted asset cache is writable.
  const packs = globalThis.pawsEmbeddedPlugins;
  if (options.root === undefined && compiled() && packs) {
    return {
      async version(name) {
        return Object.hasOwn(packs, name) ? packs[name]!.version : null;
      },
      async pack(name) {
        if (!Object.hasOwn(packs, name))
          throw new PluginPackageError("No bundled package for " + name);
        return readFile(packs[name]!.path);
      },
    };
  }
  const { timeoutMs = 120_000 } = options;
  const root =
    options.root === undefined
      ? compiled()
        ? null
        : resolve(import.meta.dir, "../..")
      : options.root;

  const folderOf = (name: string) =>
    root === null || !name.startsWith(PREFIX)
      ? null
      : join(root, "packages", `plugin-${name.slice(PREFIX.length)}`);

  async function version(name: string): Promise<string | null> {
    const folder = folderOf(name);
    if (folder === null || !existsSync(folder)) return null;
    try {
      const source = await readPluginSource(folder);
      return source.name === name ? source.version : null;
    } catch (error) {
      // Why: One broken folder must not hide the other plugins or keep Paws from starting.
      journalCaught(error, "plugin-packages.clone", null);
      return null;
    }
  }

  return {
    version,

    /* Security: Packing runs the plugin's code. A process of its own keeps that code, and what it changes globally, out of the running Paws, and gets none of its settings and secrets. */
    async pack(name) {
      const folder = folderOf(name);
      if (root === null || folder === null || (await version(name)) === null)
        throw new PluginPackageError(`This Paws has no source of ${name}. Install it from a file.`);
      const out = await mkdtemp(join(tmpdir(), "paws-plugin-pack-"));
      try {
        const { PATH = "", HOME = "" } = process.env;
        const timeout = AbortSignal.timeout(timeoutMs);
        const stopped = options.shutdown ? AbortSignal.any([options.shutdown, timeout]) : timeout;
        stopped.throwIfAborted();
        const child = Bun.spawn(
          [
            process.execPath,
            "--no-env-file",
            join(root, "src/index.ts"),
            ...["plugin", "pack", "--out", out, folder],
          ],
          {
            cwd: root,
            // Why: What a killed build leaves behind goes away with this folder.
            env: { PATH, HOME, TMPDIR: out },
            stdin: "ignore",
            stdout: "ignore",
            stderr: "pipe",
            signal: stopped,
            killSignal: "SIGKILL",
          },
        );
        const [code, problem] = await Promise.all([
          child.exited,
          new Response(child.stderr).text(),
        ]);
        options.shutdown?.throwIfAborted();
        if (stopped.aborted)
          throw new PluginPackageError(`Building ${name} took too long, so it wasn't installed.`);
        if (code !== 0)
          throw new PluginPackageError(
            `Paws couldn't build ${name}. Run "bun install" in the folder that Paws runs from, then try again. ${problem.trim().slice(0, 500)}`.trim(),
          );
        const file = (await readdir(out)).find((entry) => entry.endsWith(".tgz"));
        if (file === undefined) throw new Error("The pack command wrote no file.");
        return await readFile(join(out, file));
      } finally {
        await rm(out, { recursive: true, force: true });
      }
    },
  };
}
