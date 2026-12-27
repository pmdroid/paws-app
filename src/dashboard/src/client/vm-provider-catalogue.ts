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
  kind?: "oauth-client" | "auth-key";
  canCheck?: boolean;
  check: VmProviderCheck | null;
};

export type VmPluginStatus = {
  installed?: boolean;
  id: string;
  label: string;
  credential?: { key: string; label: string; help: string };
  canCheck?: boolean;
  canPlace?: boolean;
  note?: string;
  status: VmProviderEntry;
};

export type VmProviderStatus = {
  plugins: VmPluginStatus[];
  tailscale: VmProviderEntry;
  nextCheckAt: number | null;
};
