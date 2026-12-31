import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  runCodeHostContract,
  runIssueProviderContract,
  runVmProviderContract,
  type CodeHostFixture,
  type CodeHostPlugin,
  type IssueProviderContractCheck,
  type IssueProviderContractFixture,
  type IssueSource,
  type VmProviderContract,
  type VmProviderPlugin,
} from "../plugins";
import { readPluginSource } from "./build";
import { loadPluginPackage, type LoadedPlugin } from "./load";
import { PluginPackageError, readPluginPackage } from "./manifest";

type Contract<Plugin, Fixture> = (plugin: Plugin) => Fixture | Promise<Fixture>;

/* Invariant: A contract file exports a function that gets the built plugin and returns the fixture for its kind. */
async function runContract(path: string, plugin: LoadedPlugin) {
  const module: { default?: unknown } = await import(pathToFileURL(path).href);
  if (typeof module.default !== "function")
    throw new PluginPackageError("The contract file has no default export that is a function.");
  if (plugin.definition.kind === "issue-provider") {
    const contract = module.default as Contract<IssueSource, IssueProviderContractFixture>;
    return runIssueProviderContract(await contract(plugin as IssueSource));
  }
  if (plugin.definition.kind === "vm-provider") {
    const contract = module.default as Contract<VmProviderPlugin, VmProviderContract>;
    return runVmProviderContract(await contract(plugin as VmProviderPlugin));
  }
  if (plugin.definition.kind === "code-host") {
    const contract = module.default as Contract<CodeHostPlugin, CodeHostFixture>;
    return runCodeHostContract(await contract(plugin as CodeHostPlugin));
  }
  throw new PluginPackageError("Paws has no contract for this kind of plugin yet.");
}

export async function checkPluginPackage(folder: string) {
  const source = await readPluginSource(folder);
  const plugin = await readPluginPackage(join(folder, "dist"));
  if (plugin.manifest.package !== source.name || plugin.manifest.version !== source.version)
    throw new PluginPackageError("The built package is older than package.json. Build it again.");
  const scratch = await mkdtemp(join(tmpdir(), "paws-plugin-check-"));
  try {
    const loaded = await loadPluginPackage(plugin, scratch);
    loaded.retire();
    let contract: IssueProviderContractCheck[] | null = null;
    if (source.contract) contract = await runContract(source.contract, loaded.plugin);
    return { manifest: plugin.manifest, contract };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
