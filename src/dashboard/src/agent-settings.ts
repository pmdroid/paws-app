export type AgentProfile = {
  agent: "claude" | "codex" | "grok" | "opencode";
  model: string | null;
  effort?: string;
  fast?: boolean;
};
export type AgentPreset = { implementer: AgentProfile; reviewer: AgentProfile };
export type AgentRole = "implementer" | "reviewer";
export type AccountLists = {
  implementer?: string[];
  reviewer?: string[];
  reviewerFallback?: string[];
};
export type EnvironmentSource = { source: "environment"; variable: string };
export type AgentSettings = {
  defaults: Record<
    AgentRole,
    AgentProfile & {
      source?: { variable: string };
      sources?: Partial<Record<"agent" | "model" | "effort", EnvironmentSource>>;
    }
  > & {
    /** Read-only: set by PAWS_DEFAULT_REVIEWER_FALLBACK_* on the Paws host. */
    reviewerFallback?: AgentProfile & { source?: { variable: string } };
    /** Read-only: set by PAWS_DEFAULT_HELPER_* on the Paws host. */
    helper?: AgentProfile & { source?: { variable: string } };
    accounts?: AccountLists;
  };
  presets?: Record<string, AgentPreset>;
  allowed?: {
    agents?: AgentProfile["agent"][];
    models?: Partial<Record<AgentProfile["agent"], string[]>>;
  };
  failoverContext?: "note" | "recent" | "full";
  revision?: string;
  grok?: { path: string | null; allowApiKey: boolean };
  opencode?: { path: string | null };
  /** CI fix attempts. Missing means 3. Settings → Merging owns the other merge choices. */
  merge?: { ciFixAttempts?: number };
  /** How long a task may wait for a runner slot. Missing means 24 hours. Null cap means no cap. */
  queue?: { startTimeoutHours: number; maxRunningPerOwner?: number | null };
};
export type AgentModelCatalog = {
  agent: AgentProfile["agent"];
  models: {
    id: string;
    /** "Opus 5.5 · 1M context" for a 1M context entry. */
    name: string;
    longContext?: boolean;
    fast?: boolean;
    efforts: { id: string; name: string }[] | null;
  }[];
  efforts: { id: string; name: string }[];
  updatedAt: number;
};
