import { releaseNetworkIssueVmHoldsSteps, type Db } from "../db";
import { readVmProviderToken } from "../config";
import { vmKeyOf, type VmProviderPlugin } from "../plugins";
import { isProvisioningError } from "../provisioning";
import type { VmProviderCheckResult, VmProviderChecks, VmProviderKeyCheck } from "./checks";

type Bundled = {
  definition: { name: string; vm?: { label: string } };
  checkKey(): Promise<{ state: "working"; inventory: string }>;
};

export function bundledKeyCheck(plugin: Bundled): VmProviderKeyCheck {
  const label = (plugin.definition.vm?.label ?? plugin.definition.name).toLowerCase();
  return async () => {
    try {
      const { state, inventory } = await plugin.checkKey();
      return {
        state,
        message: `${label} accepted the key.`,
        facts: [
          { name: "key", text: `${label} accepted the key`, level: "ok" },
          { name: "vms", text: inventory, level: "ok" },
        ],
      };
    } catch (error) {
      return failedKeyCheck(label, error);
    }
  };
}

export function vmPluginKeyChecks(
  home: string,
  bundled: readonly Bundled[],
  installed: readonly Pick<VmProviderPlugin, "definition" | "checkKey">[],
) {
  const checks = Object.fromEntries(
    bundled.map((plugin) => [plugin.definition.name, bundledKeyCheck(plugin)]),
  );
  for (const plugin of installed) {
    const id = plugin.definition.name;
    if (
      typeof plugin.checkKey !== "function" ||
      !vmKeyOf(plugin.definition) ||
      Object.hasOwn(checks, id) ||
      ["host", "constructor"].includes(id)
    )
      continue;
    const check = plugin.checkKey.bind(plugin);
    checks[id] = async (signal) => {
      try {
        const key = readVmProviderToken(home, id);
        if (!key || signal.aborted) return failedKeyCheck(id, null);
        // Security: Only accept a known state. Plugin output and errors may contain the key.
        const { state } = await check(key, signal);
        if (state !== "working" && state !== "limited" && state !== "rejected")
          return failedKeyCheck(id, null);
        const message = {
          working: `${id} accepted the key.`,
          limited: `${id} accepted the key with limited access.`,
          rejected: `${id} refused the key.`,
        }[state];
        const level = state === "working" ? "ok" : state === "limited" ? "warn" : "error";
        return { state, message, facts: [{ name: "key", text: message, level }] };
      } catch {
        return failedKeyCheck(id, null);
      }
    };
  }
  return checks;
}

/* Why: "Check now" on a plugin's page runs the check that Paws also runs every 6 hours, and saves its result, so the page and Health always say the same. */
export function vmPluginPageChecks(checks: VmProviderChecks, db: Db) {
  return checks.names.map((name) => {
    const id = name.includes(":") ? name : `vm-provider:${name}`;
    const run = async (_workspaceId: string, signal: AbortSignal) => {
      const row = await checks.checkNow(name, signal);
      // Why: An admin who fixed the network and checked it shouldn't wait until Paws tries again.
      if (name.startsWith("network:") && (row?.state === "working" || row?.state === "limited"))
        await db.run(releaseNetworkIssueVmHoldsSteps);
      return row
        ? { state: row.state, facts: row.facts }
        : {
            state: "limited" as const,
            facts: [{ name: "key", text: "There is no saved key that Paws can check now." }],
          };
    };
    return [id, run] as const;
  });
}

function failedKeyCheck(provider: string, error: unknown): VmProviderCheckResult {
  const code = isProvisioningError(error) ? error.code : "unknown";
  const status = isProvisioningError(error) ? error.status : null;
  const http = status === null ? "" : ` (HTTP ${status})`;
  if (code === "unauthorized" || status === 401 || status === 403 || code === "no_token") {
    const message =
      code === "no_token"
        ? `The saved ${provider} key is not in a form ${provider} accepts.`
        : `${provider} refused the key${http}.`;
    return {
      state: "rejected",
      message,
      facts: [{ name: "key", text: message, level: "error" }],
    };
  }
  const message =
    code === "timeout"
      ? `${provider} did not answer in time${http}.`
      : `${provider} could not be reached${http}.`;
  return { state: "unreachable", message, facts: [{ name: "key", text: message, level: "error" }] };
}
