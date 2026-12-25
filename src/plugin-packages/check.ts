import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  runIssueProviderContract,
  type IssueProviderContractCheck,
  type IssueProviderContractFixture,
  type IssueSource,
} from "../plugins";
import { readPluginSource } from "./build";
import { loadPluginPackage } from "./load";
import { PluginPackageError, readPluginPackage } from "./manifest";

/* Invariant: A tracker plugin's contract file exports a function that gets the built plugin and returns a fixture for the shared tracker contract. */
export type IssueSourceContract = (
  plugin: IssueSource,
) => IssueProviderContractFixture | Promise<IssueProviderContractFixture>;

async function contractOf(path: string): Promise<IssueSourceContract> {
  const module: { default?: unknown } = await import(pathToFileURL(path).href);
  if (typeof module.default !== "function")
    throw new PluginPackageError("The contract file has no default export that is a function.");
  return module.default as IssueSourceContract;
}

export async function checkPluginPackage(folder: string) {
  const source = await readPluginSource(folder);
  const plugin = await readPluginPackage(join(folder, "dist"));
  if (plugin.manifest.package !== source.name || plugin.manifest.version !== source.version)
    throw new PluginPackageError("The built package is older than package.json. Build it again.");
  const scratch = await mkdtemp(join(tmpdir(), "paws-plugin-check-"));
  try {
    const loaded = await loadPluginPackage(plugin, scratch);
    let contract: IssueProviderContractCheck[] | null = null;
    if (plugin.manifest.kind === "issue-provider" && source.contract)
      contract = await runIssueProviderContract(
        await (
          await contractOf(source.contract)
        )(loaded as IssueSource),
      );
    return { manifest: plugin.manifest, contract };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
