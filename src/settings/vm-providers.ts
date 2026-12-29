import { loadSettings, writeMemberVmProviderOff, savedVmProviderKeys } from "../config";
import { refreshStoredSecrets } from "../credentials";
import {
  vmProviderCheckSteps,
  readSettingSteps,
  updateSettingSteps,
  workspaceIssueVmProvidersSteps,
  type Db,
  type VmProviderCheckRow,
} from "../db";
import { journalCaught } from "../journal";
import { shippedPluginLabel } from "../plugins";
import { networkFor, networkCheck, networkSchema } from "../network";
import { isWorkspaceAdmin } from "../workspace";
import { json, localRequest, readJson, sameToken } from "./handler";

export const VM_PROVIDERS_SETTINGS_PATH = "/api/settings/vm-providers";

type VmPluginEntry = {
  installed?: boolean;
  id: string;
  label: string;
  canPlace: boolean;
  note?: string;
  // Why: An admin turns such a provider on and off in the plugin's own form.
  operatorStatus?: { set: boolean; off: boolean };
};

export type VmPluginCatalogue = () => readonly VmPluginEntry[] | null;

export type VmProvidersSettingsOptions = {
  home: string;
  store: Db;
  pluginCatalogue?: VmPluginCatalogue;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  workspaceId?: string;
  userId?: string;
  audit: (action: string, subject: string) => Promise<void>;
  now?: () => number;
};

export async function handleVmProvidersSettingsRequest(
  request: Request,
  options: VmProvidersSettingsOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== VM_PROVIDERS_SETTINGS_PATH) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "VM providers are only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can manage VM providers." }, 403);
  if (request.method === "GET") return status(options);
  if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  const body = (await readJson(request).catch(() => null)) as Record<string, unknown> | null;
  const provider = body?.provider;
  if (body?.network !== undefined) {
    const active = networkFor(options.store);
    const parsed = networkSchema.safeParse(body);
    const raw = await options.store.run((q) => readSettingSteps(q, "network.v1"));
    // Why: A choice whose plugin is gone stays saved while an admin changes something else.
    const known = [...(active?.choices ?? []), savedNetwork(raw).network];
    if (!parsed.success || !known.includes(parsed.data.network))
      return json(
        {
          error:
            "Choose an installed network and enter valid CIDRs, *.suffix names and a preview host.",
        },
        400,
      );
    await options.store.transaction((q) =>
      updateSettingSteps(
        q,
        "network.v1",
        () => JSON.stringify(parsed.data),
        (options.now ?? Date.now)(),
      ),
    );
    await options.audit("settings.vm_providers", "Selected network " + parsed.data.network);
    return status(options);
  }
  if (
    typeof provider !== "string" ||
    !options.pluginCatalogue?.()?.some((p) => p.id === provider && !p.operatorStatus) ||
    typeof body?.off !== "boolean"
  )
    return json({ error: "Name a provider and whether it is off." }, 400);
  try {
    await writeMemberVmProviderOff(options.home, provider, body.off);
  } catch (error) {
    journalCaught(error, "vm-providers.handleVmProvidersSettingsRequest.write", null);
    return json({ error: "VM provider settings could not be saved" }, 503);
  }
  await options.audit("settings.vm_providers", `Turned ${provider} ${body.off ? "off" : "on"}`);
  return status(options);
}

const savedNetwork = (raw: string | null) => networkSchema.parse(raw ? JSON.parse(raw) : {});

async function status(options: VmProvidersSettingsOptions): Promise<Response> {
  let off: string[];
  try {
    off = loadSettings(options.home).vmSizes?.offProviders ?? [];
  } catch (error) {
    journalCaught(error, "vm-providers.status", null);
    return json({ error: "VM provider settings could not be read" }, 503);
  }
  const catalogue = options.pluginCatalogue?.() ?? null;
  await refreshStoredSecrets();
  const saved = savedVmProviderKeys(options.home);
  const issues =
    catalogue && options.workspaceId
      ? await options.store.run((q) => workspaceIssueVmProvidersSteps(q, options.workspaceId!))
      : [];
  const missing: VmPluginEntry[] = [...new Set([...saved, ...off, ...issues])]
    .filter((id) => catalogue && id !== "host" && !catalogue.some((p) => p.id === id))
    .map((id) => ({
      id,
      label: shippedPluginLabel("vm-provider", id),
      installed: false,
      canPlace: false,
    }));
  const plugins = await Promise.all(
    [...(catalogue ?? []), ...missing].map(async ({ operatorStatus, ...plugin }) => {
      const row = await options.store.run((q) => vmProviderCheckSteps(q, plugin.id));
      return {
        ...plugin,
        ...(operatorStatus ? { managed: true } : {}),
        status: {
          set: saved.includes(plugin.id),
          off: off.includes(plugin.id),
          ...operatorStatus,
          check: row === null ? null : publicCheck(row),
        },
      };
    }),
  );
  const active = networkFor(options.store);
  const rawNetwork = await options.store.run((q) => readSettingSteps(q, "network.v1"));
  const settings = savedNetwork(rawNetwork);
  const planned = active && {
    next: await active.choose(settings),
    automatic: (await active.choose({ ...settings, network: "auto" })).network,
  };
  const network = active
    ? await options.store.run(function* (q) {
        const reach = yield* readSettingSteps(q, "network-reach.v1");
        const preview = yield* readSettingSteps(q, "network-preview.v1");
        const check = yield* vmProviderCheckSteps(q, "network:" + active.settings.network);
        return {
          active: active.settings.network,
          choices: active.choices,
          settings,
          ...planned,
          check: networkCheck(active),
          setup: check ? publicCheck(check) : null,
          reach: reach ? JSON.parse(reach) : null,
          preview: preview ? JSON.parse(preview) : null,
        };
      })
    : undefined;

  return json({ network, plugins });
}

function publicCheck({ state, message, facts, checkedAt, lastWorkingAt }: VmProviderCheckRow) {
  return { state, message, facts, checkedAt, lastWorkingAt };
}
