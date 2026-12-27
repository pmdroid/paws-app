import {
  loadSettings,
  MEMBER_VM_PROVIDERS,
  writeMemberVmProviderOff,
  savedVmProviderKeys,
  vmProviderTokenStatus,
} from "../config";
import {
  vmProviderCheckSteps,
  readSettingSteps,
  updateSettingSteps,
  workspaceIssueVmProvidersSteps,
  type Db,
  type VmProviderCheckRow,
  type VmProviderKeyName,
} from "../db";
import { journalCaught } from "../journal";
import { knownVm } from "../plugins";
import { networkFor, networkCheck, networkSchema } from "../network";
import { isWorkspaceAdmin } from "../workspace";
import { json, localRequest, readJson, sameToken } from "./handler";
import {
  KEYS,
  keyName,
  mayClearKey,
  VM_PROVIDER_CHECK_BOUND_MS,
  type VmProviderCheckService,
} from "./runner-vm-keys";

export const VM_PROVIDERS_SETTINGS_PATH = "/api/settings/vm-providers";
export const VM_PROVIDERS_CHECK_PATH = "/api/settings/vm-providers/check";
export const VM_PROVIDER_CHECK_REUSE_MS = 30_000;

type VmPluginEntry = {
  installed?: boolean;
  id: string;
  label: string;
  credential?: { key: keyof typeof KEYS; label: string; help: string };
  canCheck?: boolean;
  canPlace: boolean;
  note?: string;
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

const checked = Object.values(KEYS).map((k) => k.check);
const isProviderKey = (name: unknown): name is string =>
  typeof name === "string" && checked.includes(name);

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
    if (typeof key !== "string" || (!isProviderKey(key) && !options.checks.canCheck?.(key)))
      return json({ error: "Name a VM provider key to check." }, 400);
    await checkOnce(options, key, now);
    return status(options);
  }
  const provider = body?.provider;
  if (body?.network !== undefined) {
    const active = networkFor(options.store);
    const parsed = networkSchema.safeParse(body);
    if (!parsed.success || !active?.choices.includes(parsed.data.network))
      return json(
        {
          error:
            "Choose an installed network and enter valid CIDRs, *.suffix names and a preview host.",
        },
        400,
      );
    await options.store.transaction((q) =>
      updateSettingSteps(q, "network.v1", () => JSON.stringify(parsed.data), now()),
    );
    await options.audit("settings.vm_providers", "Selected network " + parsed.data.network);
    return status(options);
  }
  if (
    typeof provider !== "string" ||
    (!MEMBER_VM_PROVIDERS.some((p) => p === provider) &&
      !options
        .pluginCatalogue?.()
        ?.some((p) => p.id === provider && !p.operatorStatus && p.credential)) ||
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
  let off: string[];
  try {
    off = loadSettings(options.home).vmSizes?.offProviders ?? [];
  } catch (error) {
    journalCaught(error, "vm-providers.status", null);
    return json({ error: "VM provider settings could not be read" }, 503);
  }
  const catalogue = options.pluginCatalogue?.() ?? null;
  const saved = catalogue ? savedVmProviderKeys(options.home) : [];
  const issues =
    catalogue && options.workspaceId
      ? await options.store.run((q) => workspaceIssueVmProvidersSteps(q, options.workspaceId!))
      : [];
  const absent = [...new Set([...saved, ...off, ...issues])].filter(
    (id) => catalogue && id !== "host" && !catalogue.some((p) => p.id === id),
  );
  const clearable = new Set<string>();
  for (const id of saved) if (await mayClearKey(options, id)) clearable.add(id);
  const missing: VmPluginEntry[] = absent.map((id) => ({
    id,
    label: knownVm(id)?.label ?? id,
    installed: false,
    canPlace: false,
    ...(clearable.has(id)
      ? { credential: { key: keyName(id), label: knownVm(id)?.keyLabel ?? id + " key", help: "" } }
      : {}),
  }));
  const plugins = [...(catalogue ?? []), ...missing];
  const names = [
    ...new Set([...checked, ...plugins.filter((p) => !p.operatorStatus).map((p) => p.id)]),
  ];
  const entries = await Promise.all(
    names.map(async (name) => {
      const row = await options.store.run((q) => vmProviderCheckSteps(q, name));
      return [
        name,
        {
          set: absent.includes(name)
            ? saved.includes(name)
            : (KEYS[keyName(name)]?.status(options.home) ??
                vmProviderTokenStatus(options.home, name)) === "readable",
          off: off.includes(name),
          check: row === null ? null : publicCheck(row),
        },
      ] as const;
    }),
  );
  const byId = Object.fromEntries(entries);
  const active = networkFor(options.store);
  const network = active
    ? await options.store.run(function* (q) {
        const raw = yield* readSettingSteps(q, "network.v1");
        const reach = yield* readSettingSteps(q, "network-reach.v1");
        const preview = yield* readSettingSteps(q, "network-preview.v1");
        const check = yield* vmProviderCheckSteps(q, "network:" + active.settings.network);
        return {
          canCheck: !!active.plugin?.check,
          active: active.settings.network,
          choices: active.choices,
          settings: raw ? networkSchema.parse(JSON.parse(raw)) : active.settings,
          check: networkCheck(active),
          setup: check ? publicCheck(check) : null,
          reach: reach ? JSON.parse(reach) : null,
          preview: preview ? JSON.parse(preview) : null,
        };
      })
    : undefined;

  return json({
    network,
    ...Object.fromEntries(entries.filter(([id]) => isProviderKey(id))),
    plugins: plugins.map(({ operatorStatus, ...plugin }) => ({
      ...plugin,
      ...(plugin.installed !== false && options.checks.canCheck?.(plugin.id)
        ? { canCheck: true }
        : {}),
      status: byId[plugin.id] ?? {
        set: operatorStatus?.set ?? false,
        off: operatorStatus?.off ?? true,
        check: null,
      },
    })),
    nextCheckAt: await options.checks.nextCheckAt(),
  });
}

function publicCheck({ state, message, facts, checkedAt, lastWorkingAt }: VmProviderCheckRow) {
  return { state, message, facts, checkedAt, lastWorkingAt };
}
