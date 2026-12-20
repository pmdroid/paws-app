export type VmProviderCheck = {
  state: "working" | "limited" | "rejected" | "unreachable";
  message: string;
  facts: { name: string; text: string; level: "ok" | "warn" | "error" }[];
  checkedAt: number;
  lastWorkingAt: number | null;
};

export type VmProviderEntry = {
  set: boolean;
  off?: boolean;
  vms?: { vmName: string; runnerId: string | null; step: string; failure?: string | null }[];
  check: VmProviderCheck | null;
};

export type VmPluginStatus = {
  id: string;
  label: string;
  credential?: { key: string; label: string; help: string };
  canCheck?: boolean;
  canPlace?: boolean;
  supportsSnapshots?: boolean;
  options?: readonly ("runnerImage" | "standalone")[];
  note?: string;
  status: VmProviderEntry;
};

export type VmProviderStatus = {
  pluginsEnabled: boolean;
  plugins: VmPluginStatus[];
  tailscale: VmProviderEntry;
  nextCheckAt: number | null;
};
