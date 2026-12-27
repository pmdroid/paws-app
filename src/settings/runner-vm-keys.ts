import { removeSecret, saveSecret } from "../credentials";
import {
  vmProviderTokenPath,
  savedVmProviderKeys,
  vmProviderTokenStatus,
  tailscaleAuthKeyPath,
  tailscaleAuthKeyStatus,
} from "../config";
import {
  deleteVmProviderCheckSteps,
  openVmAllocationsSteps,
  pluginInUseSteps,
  pluginPackagesSteps,
  releaseTailnetIssueVmHoldsSteps,
  type Db,
  type VmProviderCheckRow,
  type VmProviderKeyName,
} from "../db";
import { KNOWN_VMS, knownVm } from "../plugins";
import { isWorkspaceAdmin } from "../workspace";
import { json, localRequest, readJson, sameToken } from "./handler";

export const RUNNER_VM_KEYS_SETTINGS_PATH = "/api/settings/runner-vm-keys";

export const VM_PROVIDER_CHECK_BOUND_MS = 10_000;

export type VmProviderCheckService = {
  canCheck?(name: string): boolean;
  run(name: VmProviderKeyName, signal?: AbortSignal): Promise<VmProviderCheckRow | null>;
  nextCheckAt(): Promise<number | null>;
};

export type RunnerVmKeysSettingsOptions = {
  home: string;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  store?: Db;
  audit: (action: string, subject: string) => Promise<void>;
  checks?: VmProviderCheckService;
  pluginCatalogue?: import("./vm-providers").VmPluginCatalogue;
};

function providerKey(id: string, label: string) {
  return {
    path: (home: string) => vmProviderTokenPath(home, id),
    status: (home: string) => vmProviderTokenStatus(home, id),
    label,
    check: id,
  };
}
export const keyName = (id: string) => knownVm(id)?.keyName ?? id;
export const KEYS: Record<string, ReturnType<typeof providerKey>> = {
  ...Object.fromEntries(
    KNOWN_VMS.flatMap((p) =>
      "member" in p ? [[keyName(p.id), providerKey(p.id, p.keyLabel)]] : [],
    ),
  ),
  tailscale: {
    path: tailscaleAuthKeyPath,
    status: tailscaleAuthKeyStatus,
    label: "Tailscale key",
    check: "tailscale",
  },
};
/* Why: Only Hetzner's token deletes a server that still costs money, so it stays while its plugin is there or a server may exist. */
export async function mayClearKey(
  { store, pluginCatalogue }: Pick<RunnerVmKeysSettingsOptions, "store" | "pluginCatalogue">,
  id: string,
): Promise<boolean> {
  if (!knownVm(id)?.ownSettings) return true;
  const running = pluginCatalogue?.();
  if (!store || !running || running.some((plugin) => plugin.id === id)) return false;
  return store.run(function* (q) {
    // Why: Another Paws on this database can start a server as long as the package is installed.
    const installed = (yield* pluginPackagesSteps(q)).some(
      (row) => row.kind === "vm-provider" && row.pluginId === id,
    );
    return (
      !installed &&
      !(yield* pluginInUseSteps(q, "vm-provider", id)) &&
      (yield* openVmAllocationsSteps(q, id)).length === 0
    );
  });
}

export async function handleRunnerVmKeysSettingsRequest(
  request: Request,
  options: RunnerVmKeysSettingsOptions,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== RUNNER_VM_KEYS_SETTINGS_PATH) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Runner VM keys are only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can manage runner VM keys." }, 403);
  const extra = (options.pluginCatalogue?.() ?? []).flatMap(({ id, credential }) =>
    !knownVm(id) && credential?.key === id && id !== "tailscale"
      ? [[id, providerKey(id, credential.label)] as const]
      : [],
  );
  const keysByName: typeof KEYS = { ...KEYS, ...Object.fromEntries(extra) };
  if (request.method === "DELETE")
    for (const id of savedVmProviderKeys(options.home))
      if (await mayClearKey(options, id)) keysByName[keyName(id)] ??= providerKey(id, id + " key");
  const isKey = (name: unknown): name is string =>
    typeof name === "string" && Object.hasOwn(keysByName, name);
  const set = (name: string) => keysByName[name]!.status(options.home) === "readable";
  const keys = () => Object.fromEntries(Object.keys(keysByName).map((id) => [id, set(id)]));
  const status = () => json(keys());
  if (request.method === "GET") return status();
  if (request.method !== "PUT" && request.method !== "DELETE")
    return json({ error: "Method not allowed" }, 405);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  if (request.method === "DELETE") {
    const name = url.searchParams.get("key");
    if (!isKey(name)) return json({ error: "Name a key to clear." }, 400);
    await removeSecret(keysByName[name]!.path(options.home));
    await options.store?.run((q) => deleteVmProviderCheckSteps(q, keysByName[name]!.check));
    await options.audit("settings.runner_vm_keys", `Cleared the ${keysByName[name]!.label}`);
    return status();
  }
  const body = (await readJson(request).catch(() => null)) as Record<string, unknown> | null;
  const values = Object.entries(body ?? {}).flatMap(([name, value]) =>
    isKey(name) && typeof value === "string" ? [[name, value.trim()] as const] : [],
  );
  if (values.length === 0 || values.some(([, value]) => !/^\S{1,4096}$/.test(value)))
    return json({ error: "Enter a key without spaces." }, 400);
  if (values.some(([name, value]) => name === "tailscale" && !value.startsWith("tskey-")))
    return json(
      {
        error:
          "Enter a Tailscale OAuth client secret (tskey-client-…) or an auth key (tskey-auth-…).",
      },
      400,
    );
  for (const [name, value] of values) {
    await saveSecret(keysByName[name]!.path(options.home), value);
    if (name === "tailscale") {
      await forgetTailnetJoin(options.store);
      await options.store?.run((q) => releaseTailnetIssueVmHoldsSteps(q));
    }
    await options.audit("settings.runner_vm_keys", `Saved the ${keysByName[name]!.label}`);
  }
  if (options.checks === undefined) return status();
  let check: VmProviderCheckRow | null = null;
  for (const [name] of values)
    check = await options.checks.run(
      keysByName[name]!.check,
      AbortSignal.timeout(VM_PROVIDER_CHECK_BOUND_MS),
    );
  return json({ ...keys(), check });
}

async function forgetTailnetJoin(store: Db | undefined): Promise<void> {
  await store?.run((q) => deleteVmProviderCheckSteps(q, "tailscale"));
}
