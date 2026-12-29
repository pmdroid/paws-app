import { journal, journalCaught } from "../journal";
import type { NamedPlugins, PluginPackages } from "./install";
import { PluginPackageError } from "./manifest";
import type { InstalledPlugins } from "./startup";

const RETRY_MS = 5 * 60_000;
const WAIT_MS = 2 * 60_000;

/* Why: Installs what a paws.yaml names, so that work doesn't wait for a person. Returns why it couldn't. */
export function createNamedPluginInstall(options: {
  packages: Pick<PluginPackages, "installNamed">;
  installed: Pick<InstalledPlugins, "off" | "sync">;
  now?: () => number;
  waitMs?: number;
}): (named: readonly NamedPlugins[]) => Promise<string | null> {
  const { packages, installed, now = Date.now, waitMs = WAIT_MS } = options;
  const failed = new Map<string, { problem: string; until: number }>();
  const running = new Map<string, Promise<string | null>>();

  async function install(named: NamedPlugins, key: string): Promise<string | null> {
    const before = failed.get(key);
    if (before && now() < before.until) return before.problem;
    try {
      await packages.installNamed(named);
      failed.delete(key);
      return null;
    } catch (error) {
      journalCaught(error, "pluginPackages.installNamed", null);
      const problem =
        error instanceof PluginPackageError ? error.message : "The plugin couldn't be installed.";
      failed.set(key, { problem, until: now() + RETRY_MS });
      return problem;
    }
  }

  async function once(named: NamedPlugins): Promise<string | null> {
    const key = JSON.stringify([named.agent, named.provider ?? null]);
    const work = running.get(key) ?? install(named, key).finally(() => running.delete(key));
    running.set(key, work);
    return work;
  }

  async function all(named: readonly NamedPlugins[]): Promise<string | null> {
    const problems = new Set<string>();
    for (const entry of named) {
      const problem = await once(entry);
      if (problem !== null) problems.add(problem);
    }
    if (await installed.sync()) journal("started plugins that paws.yaml names");
    return problems.size ? [...problems].join(" ") : null;
  }

  return async (named) => {
    if (installed.off || named.length === 0) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve("The installation is still running."), waitMs);
    });
    return Promise.race([all(named), late]).finally(() => clearTimeout(timer));
  };
}
