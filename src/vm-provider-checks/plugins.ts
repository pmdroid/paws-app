import { readVmProviderToken, vmProviderInfo } from "../config";
import { vmPluginKey, type VmProviderPlugin } from "../plugins";
import { isProvisioningError } from "../provisioning";
import type { VmProviderCheckResult, VmProviderKeyCheck } from "./checks";

type Bundled = {
  definition: { name: string; vm: { label: string } };
  checkKey(): Promise<{ state: "working"; inventory: string }>;
};

export function bundledKeyCheck(plugin: Bundled): VmProviderKeyCheck {
  const label = plugin.definition.vm.label.toLowerCase();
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
  installed: readonly Pick<VmProviderPlugin, "definition" | "secret" | "checkKey">[],
) {
  const checks = Object.fromEntries(
    bundled.map((plugin) => [plugin.definition.name, bundledKeyCheck(plugin)]),
  );
  for (const plugin of installed) {
    const id = plugin.definition.name;
    if (
      typeof plugin.checkKey !== "function" ||
      !vmPluginKey(plugin) ||
      [plugin.secret, plugin.definition.vm?.secret].some((key) => key && key.name !== id) ||
      vmProviderInfo(id) ||
      ["host", "tailscale", "constructor"].includes(id)
    )
      continue;
    const check = plugin.checkKey.bind(plugin);
    checks[id] = async (signal) => {
      try {
        const key = readVmProviderToken(home, id, false);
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
