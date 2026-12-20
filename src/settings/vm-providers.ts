import {
  vmConfigurationPatch,
  vmConfigurationView,
  type VmPluginSettings,
} from "./vm-plugin-configuration";
import {
  loadSettings,
  MEMBER_VM_PROVIDERS,
  writeMemberVmProviderOff,
  type MemberVmProviderName,
} from "../config";
import {
  vmProviderCheckSteps,
  VM_PROVIDER_KEY_NAMES,
  workspaceMemberVmsSteps,
  type Db,
  type VmProviderCheckRow,
  type VmProviderKeyName,
} from "../db";
import { journalCaught } from "../journal";
import { isWorkspaceAdmin } from "../workspace";
import { json, localRequest, readJson, sameToken } from "./handler";
import { KEYS, VM_PROVIDER_CHECK_BOUND_MS, type VmProviderCheckService } from "./runner-vm-keys";

export const VM_PROVIDERS_SETTINGS_PATH = "/api/settings/vm-providers";
export const VM_PROVIDERS_CHECK_PATH = "/api/settings/vm-providers/check";
export const VM_PROVIDER_CHECK_REUSE_MS = 30_000;

type VmPluginEntry = {
  id: string;
  label: string;
  credential?: { key: keyof typeof KEYS; label: string; help: string };
  canCheck?: boolean;
  canPlace: boolean;
  canCreateMemberVm?: boolean;
  note?: string;
  configuration?: VmPluginSettings;
  operatorStatus?: { set: boolean; off: boolean };
};

export type VmPluginCatalogue = () => readonly VmPluginEntry[] | null;

export type VmProvidersSettingsOptions = {
  home: string;
  store: Db;
  checks: VmProviderCheckService;
  pluginCatalogue?: VmPluginCatalogue;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  workspaceId?: string;
  userId?: string;
  audit: (action: string, subject: string) => Promise<void>;
  now?: () => number;
};

const KEY_FOR: Record<VmProviderKeyName, keyof typeof KEYS> = {
  "exe-dev": "exeDev",
  boat: "boat",
  tailscale: "tailscale",
};

const isProviderKey = (name: unknown): name is VmProviderKeyName =>
  typeof name === "string" && (VM_PROVIDER_KEY_NAMES as readonly string[]).includes(name);
const isOffable = (name: unknown): name is MemberVmProviderName =>
  typeof name === "string" && (MEMBER_VM_PROVIDERS as readonly string[]).includes(name);

export async function handleVmProvidersSettingsRequest(
  request: Request,
  options: VmProvidersSettingsOptions,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (path !== VM_PROVIDERS_SETTINGS_PATH && path !== VM_PROVIDERS_CHECK_PATH) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "VM providers are only available on the local Paws origin" }, 403);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can manage VM providers." }, 403);
  const now = options.now ?? Date.now;
  const allowed = path === VM_PROVIDERS_CHECK_PATH ? ["POST"] : ["GET", "PUT"];
  if (!allowed.includes(request.method)) return json({ error: "Method not allowed" }, 405);
  if (request.method === "GET") return status(options);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  const body = (await readJson(request).catch(() => null)) as Record<string, unknown> | null;
  if (request.method === "POST") {
    const key = body?.key;
    if (!isProviderKey(key)) return json({ error: "Name a VM provider key to check." }, 400);
    await checkOnce(options, key, now);
    return status(options);
  }
  const provider = body?.provider;
  if (body && Object.hasOwn(body, "configuration")) {
    if (typeof provider !== "string" || Object.keys(body).length !== 2)
      return json({ error: "Name a VM plugin and its configuration fields." }, 400);
    const settings = options.pluginCatalogue?.()?.find(({ id }) => id === provider)?.configuration;
    if (!settings) return json({ error: "This provider has no editable settings." }, 404);
    const actor = settingsActor(options);
    if (
      !actor ||
      !options.trustedOrigin ||
      request.headers.get("origin") !== options.trustedOrigin ||
      !(await settings.canEdit(actor))
    )
      return json({ error: "You cannot edit this provider's configuration." }, 403);
    const patch = vmConfigurationPatch(settings.description, body.configuration);
    if (!patch)
      return json({ error: "Check the provider's configuration fields and try again." }, 400);
    try {
      await settings.save(actor, patch);
    } catch {
      return json(
        {
          error:
            "Provider configuration could not be saved. Refresh its status before trying again.",
        },
        409,
      );
    }
    await options.audit("settings.vm_providers", `Updated configuration for ${provider}`);
    return status(options);
  }

  if (provider === "tailscale")
    return json({ error: "Tailscale can't be turned off: every provider needs it." }, 400);
  if (!isOffable(provider) || typeof body?.off !== "boolean")
    return json({ error: "Name a provider and whether it is off." }, 400);
  try {
    await writeMemberVmProviderOff(options.home, provider, body.off);
  } catch (error) {
    journalCaught(error, "vm-providers.handleVmProvidersSettingsRequest.write", null);
    return json({ error: "Member VM settings could not be saved" }, 503);
  }
  await options.audit("settings.vm_providers", `Turned ${provider} ${body.off ? "off" : "on"}`);
  return status(options);
}

function settingsActor(options: VmProvidersSettingsOptions) {
  return options.workspaceId !== undefined && options.userId !== undefined
    ? { workspaceId: options.workspaceId, userId: options.userId }
    : undefined;
}

const inFlight = new WeakMap<VmProviderCheckService, Map<VmProviderKeyName, Promise<void>>>();

function checkOnce(
  options: VmProvidersSettingsOptions,
  key: VmProviderKeyName,
  now: () => number,
): Promise<void> {
  const flights = inFlight.get(options.checks) ?? new Map<VmProviderKeyName, Promise<void>>();
  inFlight.set(options.checks, flights);
  const running = flights.get(key);
  if (running !== undefined) return running;
  const flight = (async () => {
    const stored = await options.store.run((q) => vmProviderCheckSteps(q, key));
    if (stored !== null && now() - stored.checkedAt < VM_PROVIDER_CHECK_REUSE_MS) return;
    await options.checks.run(key, AbortSignal.timeout(VM_PROVIDER_CHECK_BOUND_MS));
    await options.audit("settings.vm_providers", `Checked the ${key} key`);
  })().finally(() => flights.delete(key));
  flights.set(key, flight);
  return flight;
}

async function status(options: VmProvidersSettingsOptions): Promise<Response> {
  let off: MemberVmProviderName[];
  try {
    off = loadSettings(options.home).vmSizes?.offProviders ?? [];
  } catch (error) {
    journalCaught(error, "vm-providers.status", null);
    return json({ error: "Member VM settings could not be read" }, 503);
  }
  const vms =
    options.workspaceId === undefined
      ? null
      : await options.store.run((q) => workspaceMemberVmsSteps(q, options.workspaceId!));
  const entries = await Promise.all(
    VM_PROVIDER_KEY_NAMES.map(async (name) => {
      const row = await options.store.run((q) => vmProviderCheckSteps(q, name));
      return [
        name,
        {
          set: KEYS[KEY_FOR[name]].status(options.home) === "readable",
          ...(isOffable(name) ? { off: off.includes(name) } : {}),
          ...(isOffable(name) && vms !== null
            ? {
                vms: vms
                  .filter((vm) => vm.provider === name)
                  .map((vm) => ({
                    vmName: vm.vmName,
                    runnerId: vm.runnerId ?? vm.deleteRunnerId,
                    ...(vm.deleteStep === null
                      ? { step: vm.failure === null ? vm.step : "failed", failure: vm.failure }
                      : {
                          step: vm.deleteFailure === null ? "deleting" : "delete failed",
                          failure: vm.deleteFailure,
                        }),
                  })),
              }
            : {}),
          check: row === null ? null : publicCheck(row),
        },
      ] as const;
    }),
  );
  const byId = Object.fromEntries(entries);
  const catalogue = options.pluginCatalogue?.() ?? null;
  return json({
    ...byId,
    plugins: await Promise.all(
      (catalogue ?? []).map(async ({ operatorStatus, configuration, ...plugin }) => ({
        ...(configuration
          ? { configuration: await vmConfigurationView(configuration, settingsActor(options)) }
          : {}),
        ...plugin,
        status: (isProviderKey(plugin.id) ? byId[plugin.id] : undefined) ?? {
          set: operatorStatus?.set ?? false,
          off: operatorStatus?.off ?? true,
          check: null,
        },
      })),
    ),
    nextCheckAt: await options.checks.nextCheckAt(),
  });
}

function publicCheck({ state, message, facts, checkedAt, lastWorkingAt }: VmProviderCheckRow) {
  return { state, message, facts, checkedAt, lastWorkingAt };
}
