import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { PgliteInUseError, type Db } from "../db";
import { buildPluginPackage, packPluginPackage } from "./build";
import { checkPluginPackage } from "./check";
import { installPluginFile } from "./install";
import { MAX_PLUGIN_BYTES, PluginPackageError, type PluginManifest } from "./manifest";

export const PLUGIN_USAGE = `usage: paws plugin build <folder>
       paws plugin check <folder>
       paws plugin pack <folder>...
       paws plugin pack --out <output folder> <folder>
       paws plugin install <file or folder>...`;

type OpenStore = () => Promise<Readonly<{
  store: Db;
  secretsDir: string;
  close(): Promise<void>;
}> | null>;
const named = ({ label, id, version }: PluginManifest) => `${label} (${id}) ${version}`;

async function pack(folder: string, out?: string) {
  await buildPluginPackage(folder, out);
  return packPluginPackage(folder, out);
}

async function archiveAt(path: string): Promise<Uint8Array> {
  const found = await stat(path).catch(() => null);
  if (found?.isDirectory()) return (await pack(path)).archive;
  if (!found?.isFile()) throw new PluginPackageError("There is no such file or folder.");
  if (found.size > MAX_PLUGIN_BYTES) throw new PluginPackageError("The file is larger than 10 MB.");
  return readFile(path);
}

export async function runPluginCli(
  argv: readonly string[],
  print: (text: string) => void = console.log,
  fail: (text: string) => void = console.error,
  openStore?: OpenStore,
): Promise<number> {
  const [command, ...given] = argv;
  // Why: With one folder for the result, a second plugin would overwrite the first one's files.
  const out = command === "pack" && given[0] === "--out" ? resolve(given[1] ?? "") : undefined;
  const [folder, ...rest] = out === undefined ? given : given.slice(2);
  const many = command === "pack" || (command === "install" && openStore !== undefined);
  if (
    (out !== undefined && (!given[1] || rest.length)) ||
    (!many && command !== "build" && command !== "check") ||
    !folder ||
    (!many && rest.length)
  ) {
    fail(PLUGIN_USAGE);
    return 2;
  }
  const failed = (error: unknown, path = "") => {
    if (!(error instanceof PluginPackageError)) throw error;
    fail(`${path && `${path}: `}${error.message}`);
    if (error.cause instanceof Error) fail(error.cause.message);
  };
  const paths = [folder, ...rest];
  if (command === "pack") {
    let code = 0;
    for (const path of paths)
      try {
        const { manifest, archive, path: file } = await pack(resolve(path), out);
        print(`Packed ${named(manifest)}, ${Math.ceil(archive.byteLength / 1024)} KB: ${file}`);
      } catch (error) {
        failed(error, path);
        code = 1;
      }
    return code;
  }
  if (command === "install" && openStore) return install(paths, openStore, print, failed);
  try {
    if (command === "build") {
      const { manifest, bytes, folder: output } = await buildPluginPackage(resolve(folder));
      print(
        `Built ${named(manifest)}: ${Math.ceil(bytes / 1024)} KB in ${output}\nSHA-256 ${manifest.sha256}`,
      );
      return 0;
    }
    const { manifest, contract } = await checkPluginPackage(resolve(folder));
    print(`${named(manifest)} loads and matches its manifest.`);
    if (contract === null) {
      print("No contract was run: the plugin has none for its kind.");
      return 0;
    }
    for (const check of contract)
      print(
        `${check.ok ? "ok  " : "FAIL"} ${check.name}${check.detail ? `: ${check.detail}` : ""}`,
      );
    return contract.every(({ ok }) => ok) ? 0 : 1;
  } catch (error) {
    failed(error);
    return 1;
  }
}

async function install(
  paths: readonly string[],
  openStore: OpenStore,
  print: (text: string) => void,
  failed: (error: unknown, path?: string) => void,
) {
  const files: { path: string; archive: Uint8Array }[] = [];
  for (const path of paths)
    try {
      files.push({ path, archive: await archiveAt(resolve(path)) });
    } catch (error) {
      failed(error, path);
    }
  if (!files.length) return 1;
  let opened: Awaited<ReturnType<OpenStore>>;
  try {
    opened = await openStore();
  } catch (error) {
    if (!(error instanceof PgliteInUseError)) throw error;
    failed(
      new PluginPackageError(
        "Paws is running. Stop it first, or install the file under Workspace › Plugins.",
      ),
    );
    return 1;
  }
  if (!opened) {
    failed(
      new PluginPackageError(
        "There is no Paws database here. Start Paws once first, or set PAWS_HOME or PAWS_DATABASE_URL as Paws has it.",
      ),
    );
    return 1;
  }
  let installed = 0;
  try {
    for (const { path, archive } of files)
      try {
        const { manifest, replaced } = await installPluginFile(
          opened.store,
          opened.secretsDir,
          archive,
        );
        const from = replaced === "npm" ? " It replaces the same version from npm." : "";
        print(`Installed ${named(manifest)}.${from}`);
        installed++;
      } catch (error) {
        failed(error, path);
      }
  } finally {
    await opened.close();
  }
  if (installed) print("Start or restart Paws to run it.");
  return installed === paths.length ? 0 : 1;
}
