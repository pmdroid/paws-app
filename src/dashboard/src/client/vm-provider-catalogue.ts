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
  check: VmProviderCheck | null;
};

export type VmPluginStatus = {
  installed?: boolean;
  id: string;
  label: string;
  canPlace?: boolean;
  note?: string;
  // Why: Such a provider is turned on and off on its own page.
  managed?: true;
  status: VmProviderEntry;
};

export type VmProviderStatus = {
  plugins: VmPluginStatus[];
  network?: {
    active: string;
    choices: string[];
    /* Why: What Paws uses after a restart, and what the choice Automatic stands for now. */
    next: { network: string; reason: string };
    automatic: string;
    settings: { network: string; direct: { private: string[]; preview_host: string | null } };
    check: { ok: boolean; detail: string };
    setup: VmProviderCheck | null;
    reach: { vm: string; at: number; ok: boolean } | null;
    preview: { url: string; at: number } | null;
  };
};
