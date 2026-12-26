import { readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { storedSecrets, readSecretFile, saveSecret, secretFileExists } from "../credentials";
import { journalCaught } from "../journal";
import {
  boatVmDefinition,
  exeDevVmDefinition,
  hetznerVmDefinition,
  exeDevCatalogue,
  boatCatalogue,
  hetznerCatalogue,
  vmKeyOf,
} from "../plugins";
import { pawsPaths } from "./paths";

export function vmProviders() {
  return [
    {
      id: exeDevVmDefinition.name,
      ...exeDevVmDefinition.vm,
      key: vmKeyOf(exeDevVmDefinition),
      catalogue: exeDevCatalogue,
    },
    {
      id: boatVmDefinition.name,
      ...boatVmDefinition.vm,
      key: vmKeyOf(boatVmDefinition),
      catalogue: boatCatalogue,
    },
    {
      id: hetznerVmDefinition.name,
      ...hetznerVmDefinition.vm,
      key: vmKeyOf(hetznerVmDefinition),
      catalogue: hetznerCatalogue(),
      allocationLedger: true,
    },
  ] as const;
}

export function vmProviderInfo(id: string) {
  return vmProviders().find((p) => p.id === id);
}

export function vmProviderTokenPath(home: string, id: string) {
  const key = vmProviderInfo(id)?.id;
  if (!key) {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(id) || ["constructor", "host", "tailscale"].includes(id))
      throw new Error("Invalid VM provider name.");
    return join(pawsPaths(home).secretsDir, "vm-plugin-" + id + "-token");
  }
  return join(pawsPaths(home).secretsDir, key + "-token");
}

export function savedVmProviderKeys(home: string) {
  const dir = pawsPaths(home).secretsDir;
  const names = storedSecrets()?.map((s) => s.name) ?? (existsSync(dir) ? readdirSync(dir) : []);
  return [
    ...vmProviders()
      .filter((p) => "member" in p && secretFileExists(vmProviderTokenPath(home, p.id)))
      .map((p) => p.id),
    ...names.flatMap((name) => {
      const id = /^vm-plugin-([a-z][a-z0-9-]{0,63})-token$/.exec(name)?.[1];
      return id && !vmProviderInfo(id) && !["constructor", "host", "tailscale"].includes(id)
        ? [id]
        : [];
    }),
  ];
}
export function boatTokenPath(home: string) {
  return vmProviderTokenPath(home, boatVmDefinition.name);
}

export function readVmProviderToken(home: string, id: string, migrate = true): string | null {
  return readSecretFile(vmProviderTokenPath(home, id), migrate)?.trim() || null;
}

export async function saveVmProviderToken(home: string, id: string, token: string, first = false) {
  await saveSecret(vmProviderTokenPath(home, id), token, first);
}

export type VmProviderTokenStatus = "absent" | "empty" | "readable" | "unreadable";
export function vmProviderTokenStatus(home: string, id: string): VmProviderTokenStatus {
  if (!secretFileExists(vmProviderTokenPath(home, id))) return "absent";
  try {
    return readVmProviderToken(home, id, false) === null ? "empty" : "readable";
  } catch (error) {
    journalCaught(error, "vm-provider-tokens.vmProviderTokenStatus", null);
    return "unreadable";
  }
}

export type VmRegistry = { resolveInstalled(kind: "vm-provider", name: string): unknown };
export function requireVmProvider(name: string, registry?: VmRegistry) {
  if (name === "host") return;
  if (!(registry ? registry.resolveInstalled("vm-provider", name) : vmProviderInfo(name)))
    throw new Error(`VM provider "${name}" is not installed`);
}
