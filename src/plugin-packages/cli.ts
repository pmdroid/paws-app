import { resolve } from "node:path";
import { buildPluginPackage } from "./build";
import { checkPluginPackage } from "./check";
import { PluginPackageError } from "./manifest";

export const PLUGIN_USAGE = "usage: paws plugin build <folder>\n       paws plugin check <folder>";

export async function runPluginCli(
  argv: readonly string[],
  print: (text: string) => void = console.log,
  fail: (text: string) => void = console.error,
): Promise<number> {
  const [command, folder, ...rest] = argv;
  if ((command !== "build" && command !== "check") || !folder || rest.length) {
    fail(PLUGIN_USAGE);
    return 2;
  }
  try {
    if (command === "build") {
      const { manifest, bytes, folder: output } = await buildPluginPackage(resolve(folder));
      print(
        `Built ${manifest.label} (${manifest.id}) ${manifest.version}: ${Math.ceil(bytes / 1024)} KB in ${output}\nSHA-256 ${manifest.sha256}`,
      );
      return 0;
    }
    const { manifest, contract } = await checkPluginPackage(resolve(folder));
    print(`${manifest.label} (${manifest.id}) ${manifest.version} loads and matches its manifest.`);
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
    if (!(error instanceof PluginPackageError)) throw error;
    fail(error.message);
    if (error.cause instanceof Error) fail(error.cause.message);
    return 1;
  }
}
