import type { EnvSource } from "../config";
import {
  claimSettingSteps,
  hasOpenHetznerAllocationSteps,
  readSettingSteps,
  updateSettingSteps,
  type Db,
} from "../db";
import { loadHetznerIssueVmConfig } from "./hetzner-runtime";

export const HETZNER_UI_PROFILE = "vm-provider.hetzner.profile";
const PLACEMENT = "vm-provider.hetzner.placement";
type ApprovedConfig = NonNullable<ReturnType<typeof loadHetznerIssueVmConfig>>;
type Profile = { name: string; config: ApprovedConfig };
const slug = /^[a-z][a-z0-9-]{0,63}$/;

function approvedProfile(
  name: string,
  value: unknown,
  purpose: "create" | "cleanup" = "create",
): Profile {
  if (!slug.test(name)) throw new Error("Invalid Hetzner profile name.");
  const config = loadHetznerIssueVmConfig(
    { PAWS_HETZNER_ISSUE_VM: JSON.stringify(value) },
    purpose,
  );
  if (
    !config ||
    config.placement ||
    config.quote.location !== config.location ||
    config.quote.serverType !== config.serverType ||
    config.quote.hourlyCeilingUsdMicros <
      config.quote.serverHourlyUsdMicros + config.quote.primaryIpv4HourlyUsdMicros
  )
    throw new Error("Hetzner UI profiles must start with placement off and a matching quote.");
  return { name, config };
}

export async function openHetznerUiProfile(store: Db, source: EnvSource) {
  const raw = source.PAWS_HETZNER_UI_PROFILES;
  const stored = () => store.run((q) => readSettingSteps(q, HETZNER_UI_PROFILE));
  const saved = await stored();
  const active = saved ? (JSON.parse(saved) as Profile) : null;
  const legacy = active ? null : loadHetznerIssueVmConfig(source);
  /* Invariant: Removing or changing the approved profile must not break the original allocation's
   * cleanup. The host may renew quotes and release pins without changing the account namespace,
   * VM shape or firewall assignment.
   */
  const approved = active ? approvedProfile(active.name, active.config, "cleanup") : null;
  const profiles = legacy ? new Map<string, Profile>() : readProfiles(raw, approved !== null);
  const refresh = approved ? profiles.get(approved.name) : null;
  const current =
    approved && refresh && identity(approved.config) === identity(refresh.config)
      ? refresh.config
      : null;
  const allowPlacement = current !== null && source.PAWS_HETZNER_UI_ALLOW_PLACEMENT === "1";
  const requested = () =>
    store.run((q) => readSettingSteps(q, PLACEMENT)).then((value) => value === "on");
  return {
    config: approved
      ? { ...(current ?? approved.config), placement: allowPlacement && (await requested()) }
      : legacy,
    selected: approved?.name ?? null,
    hardVeto: !allowPlacement,
    profiles:
      !legacy && !approved
        ? Array.from(profiles.values(), ({ name, config }) => ({
            value: name,
            label: `${name} · ${config.serverType} · ${config.location} · ${config.firewallId ? "existing firewall" : "managed firewall"}`,
          }))
        : [],
    requested,
    profileUnclaimed: async () => (await stored()) === null,
    async select(name: string) {
      const profile = profiles.get(name);
      if (legacy || approved || !profile || profile.config.quote.expiresAt <= Date.now())
        throw new Error("Select an existing profile with a current, approved quote.");
      const created = await store.transaction(function* (q) {
        if (yield* hasOpenHetznerAllocationSteps(q)) return false;
        return yield* claimSettingSteps(q, HETZNER_UI_PROFILE, JSON.stringify(profile), Date.now());
      });
      if (!created)
        throw new Error("The installation already owns a Hetzner profile or allocation.");
    },
    async setPlacement(enabled: boolean) {
      if (!approved || (enabled && (!allowPlacement || current!.quote.expiresAt <= Date.now())))
        throw new Error("Placement requires a current quote and explicit host approval.");
      await store.transaction((q) =>
        updateSettingSteps(q, PLACEMENT, () => (enabled ? "on" : "off")),
      );
    },
  };
}

function readProfiles(raw: string | undefined, keepingExisting: boolean) {
  try {
    const offered: unknown = raw ? JSON.parse(raw) : {};
    if (
      !offered ||
      typeof offered !== "object" ||
      Array.isArray(offered) ||
      Object.keys(offered).length > 16
    )
      throw new Error("Malformed Hetzner profile catalogue.");
    return new Map(
      Object.entries(offered).map(([name, config]) => [name, approvedProfile(name, config)]),
    );
  } catch (error) {
    if (keepingExisting) return new Map<string, Profile>();
    throw new Error("PAWS_HETZNER_UI_PROFILES must contain at most 16 approved profiles.", {
      cause: error,
    });
  }
}

function identity(config: ApprovedConfig) {
  const { serverType, image, location, firewallId, installationId, size } = config;
  return JSON.stringify([serverType, image, location, firewallId ?? null, installationId, size]);
}
