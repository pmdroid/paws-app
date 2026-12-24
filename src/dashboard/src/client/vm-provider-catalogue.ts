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
  vms?: {
    vmName: string;
    providerVmId?: string | null;
    runnerId: string | null;
    step: string;
    failure?: string | null;
  }[];
  check: VmProviderCheck | null;
};

export type VmConfigurationValue = string | boolean | null;
export type VmConfigurationField = {
  id: string;
  label: string;
  type: "text" | "password" | "boolean";
  help?: string;
  required?: boolean;
  choices?: readonly { value: string; label: string }[];
};
export type VmConfiguration = {
  scope: "installation" | "workspace";
  canEdit: boolean;
  restartRequired: boolean;
  fields: readonly VmConfigurationField[];
  values: Record<string, VmConfigurationValue>;
};

export type VmPluginStatus = {
  installed?: boolean;
  id: string;
  label: string;
  credential?: { key: string; label: string; help: string };
  canCheck?: boolean;
  canPlace?: boolean;
  note?: string;
  configuration?: VmConfiguration;
  status: VmProviderEntry;
};

export type VmProviderStatus = {
  plugins: VmPluginStatus[];
  tailscale: VmProviderEntry;
  nextCheckAt: number | null;
};
