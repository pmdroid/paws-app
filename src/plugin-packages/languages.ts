import { listWorkspaceRepositoryNamesSteps, onlyWorkspaceSteps, type Db } from "../db";
import { journal, journalCaught } from "../journal";
import { supportedLanguages, type LanguageMatch } from "../plugins";
import { automaticInstallBlockedSteps, type PluginPackages } from "./install";
import type { InstalledPlugins } from "./startup";

type Scan = { commit: string; matches: LanguageMatch[]; evidence?: Record<string, string[]> };
type ReadTree = (
  repository: string,
  base: string | undefined,
  signal: AbortSignal,
  previous?: Scan,
) => Promise<Scan>;
type Options = {
  store: Db;
  packages: Pick<PluginPackages, "installOwn">;
  installed: Pick<InstalledPlugins, "off" | "languages" | "sync" | "leaving">;
  read: ReadTree;
  now?: () => number;
};
const RETRY_MS = 300_000;
const MAX_REPOSITORIES = 256;

export function createLanguageSupport({
  store,
  packages,
  installed,
  read,
  now = Date.now,
}: Options) {
  const cache = new Map<string, Scan>();
  const scans = new Map<string, Promise<Scan>>();
  const installing = new Map<string, Promise<void>>();
  const retry = new Map<string, number>();
  const ready = (id: string, version: string) =>
    !installed.leaving.has("language:" + id) &&
    installed.languages?.some((p) => p.language.id === id && p.language.version === version);

  function install(id: string) {
    const pending = installing.get(id);
    if (pending) return pending;
    if ((retry.get(id) ?? 0) > now()) return;
    const job = (async () => {
      try {
        await packages.installOwn("language", id);
        await installed.sync();
        if (!ready(id, supportedLanguages.byId.get(id)!.version))
          throw new Error("Check language package compatibility in Workspace › Plugins.");
        retry.delete(id);
      } catch (error) {
        retry.set(id, now() + RETRY_MS);
        journalCaught(error, "language.install", id);
      }
    })().finally(() => installing.delete(id));
    installing.set(id, job);
    return job;
  }
  function scan(name: string, base: string | undefined, signal: AbortSignal) {
    const key = name + "\0" + (base ?? "");
    const running = scans.get(key);
    if (running) return running;
    const job = read(name, base, signal, cache.get(name))
      .then((value) => {
        cache.delete(name);
        cache.set(name, value);
        if (cache.size > MAX_REPOSITORIES) cache.delete(cache.keys().next().value!);
        return value;
      })
      .finally(() => scans.delete(key));
    scans.set(key, job);
    return job;
  }
  async function prepare(
    name: string,
    base?: string,
    stop?: AbortSignal,
  ): Promise<LanguageMatch[]> {
    if (installed.off) return [];
    const timer = AbortSignal.timeout(30_000);
    const signal = stop ? AbortSignal.any([stop, timer]) : timer;
    try {
      if (!(await store.run(onlyWorkspaceSteps))) return [];
      const { matches } = await scan(name, base, signal);
      const active: LanguageMatch[] = [];
      for (const match of matches) {
        if (await store.run((q) => automaticInstallBlockedSteps(q, "language", match.id))) continue;
        if (!ready(match.id, match.version)) {
          const job = install(match.id);
          if (job) await until(job, signal);
        }
        if (
          ready(match.id, match.version) &&
          !(await store.run((q) => automaticInstallBlockedSteps(q, "language", match.id)))
        )
          active.push(match);
      }
      return active;
    } catch (error) {
      stop?.throwIfAborted();
      journalCaught(error, "language.prepare", null);
      return [];
    }
  }
  let offset = 0;
  async function refresh(signal: AbortSignal) {
    if (installed.off) return;
    const names = await store.run(function* (q) {
      const workspace = yield* onlyWorkspaceSteps(q);
      return workspace ? yield* listWorkspaceRepositoryNamesSteps(q, workspace) : [];
    });
    if (!names.length) return;
    // Why: A large installation must leave capacity for work starting now.
    for (let n = 0; n < Math.min(names.length, 10); n++) {
      signal.throwIfAborted();
      offset %= names.length;
      await prepare(names[offset++]!, undefined, signal);
    }
  }
  async function status(workspace: string) {
    if ((await store.run(onlyWorkspaceSteps)) !== workspace) return {};
    const result: Record<string, string> = {};
    for (const { id, version } of supportedLanguages.byId.values()) {
      const count = [...cache.values()]
        .flatMap((entry) => entry.matches)
        .filter((m) => m.id === id)
        .reduce((sum, m) => sum + m.roots.length, 0);
      if (!count) continue;
      const evidence = new Set([...cache.values()].flatMap((entry) => entry.evidence?.[id] ?? []));
      const blocked =
        installed.off || (await store.run((q) => automaticInstallBlockedSteps(q, "language", id)));
      const state = blocked
        ? "Disabled. Enable or reinstall to resume."
        : ready(id, version)
          ? "Ready."
          : installing.has(id)
            ? "Installing."
            : "Unavailable. Retry from Plugins or wait for the next scan.";
      result[id] =
        "Detected " +
        count +
        " project " +
        (count === 1 ? "root" : "roots") +
        (evidence.size ? " (" + [...evidence].sort().slice(0, 5).join(", ") + ")" : "") +
        ". " +
        state;
    }
    return result;
  }
  return { prepare, refresh, status };
}

async function until(work: Promise<void>, signal: AbortSignal) {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  const abort = () => {
    journal("Language plugin installation is still pending. Full checks remain required.");
    stopped.reject(signal.reason);
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    await Promise.race([work, stopped.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
