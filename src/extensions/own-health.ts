import type { Db } from "../db";
import type { InstalledExtension } from "../plugin-packages";
import { pluginIdOf } from "../plugin-settings";
import type { ExtensionCheck, Paws } from "../plugins";
import type { PluginCheckRun } from "../settings";
import { bounded } from "./bounded";
import type { OwnExtensions } from "./own";
import { reportOf } from "./signals";

const READ_MS = 20_000;
const FACTS = 32;
const DETAILS = 4096;

export const healthOf = (rows: readonly ExtensionCheck[]): Awaited<ReturnType<PluginCheckRun>> => ({
  state: !rows.every(({ ok }) => ok)
    ? "rejected"
    : rows.some(({ warn }) => warn)
      ? "limited"
      : "working",
  facts: rows.slice(0, FACTS).map(({ label, ok, detail, warn }) => ({
    name: String(label),
    text: typeof detail === "string" ? detail : ok ? "Ready" : "Unavailable",
    level: !ok ? ("error" as const) : warn ? ("warn" as const) : ("ok" as const),
  })),
});

/* Security: What a plugin says about itself or about its report. It can read here, but change nothing. */
export function createOwnHealth(store: Db, own: OwnExtensions, stop: AbortSignal) {
  async function reads<T>(
    workspaceId: string,
    installed: InstalledExtension,
    also: AbortSignal | undefined,
    secrets: string[],
    work: (paws: Paws) => Promise<T>,
  ): Promise<T | null> {
    const ready = await own.ready(workspaceId, installed);
    if (typeof ready === "string") return null;
    const signal = AbortSignal.any([
      ...[stop, AbortSignal.timeout(READ_MS)],
      ...(also ? [also] : []),
    ]);
    const place = { repository: null };
    const call = { workspaceId, place, values: ready.values, signal, readOnly: true };
    return bounded(signal, () => work(own.pawsOf(installed, call, secrets)));
  }

  return {
    check:
      (installed: InstalledExtension): PluginCheckRun =>
      async (workspaceId, signal) => {
        const rows = await reads(workspaceId, installed, signal, [], (paws) =>
          installed.extension.health!(paws),
        );
        return rows ? healthOf(rows) : { state: "limited", facts: [] };
      },
    async details(workspaceId: string, itemId: string): Promise<string | null> {
      const report = await reportOf(store, itemId);
      const installed =
        report &&
        own
          .list()
          .find(
            ({ extension: { definition, details } }) =>
              details && pluginIdOf(definition) === report.source,
          );
      if (!installed) return null;
      const secrets: string[] = [];
      const text = await reads(workspaceId, installed, undefined, secrets, (paws) =>
        installed.extension.details!(paws, report.fingerprint),
      ).catch(() => null);
      if (!text || secrets.some((value) => text.includes(value))) return null;
      return text.slice(0, DETAILS);
    },
  };
}
