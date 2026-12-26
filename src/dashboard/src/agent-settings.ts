export type AgentProfile = {
  agent: "claude" | "codex" | "grok" | "opencode";
  model: string | null;
  effort?: string;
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
  workspaceChoice?: {
    agents: { id: string; label: string; version: string }[];
    selected: { agent: string; model: string | null; effort?: string } | null;
    revision: string;
    reason: string | null;
  };
  defaults: Record<
    AgentRole,
    AgentProfile & {
      source?: { variable: string };
      sources?: Partial<Record<"agent" | "model" | "effort", EnvironmentSource>>;
    }
  > & {
    reviewerFallback?: AgentProfile & { source?: { variable: string } };
    helper?: AgentProfile & { source?: { variable: string } };
    accounts?: AccountLists;
  };
  presets?: Record<string, AgentPreset>;
  revision?: string;
  retiredAgent?: boolean;
  grok?: { path: string | null; allowApiKey: boolean };
  opencode?: { path: string | null };
  merge?: { ciFixAttempts?: number };
  queue?: { startTimeoutHours: number; maxRunningPerOwner?: number | null };
};
export type AgentModelCatalog = {
  agent: AgentProfile["agent"];
  models: {
    id: string;
    name: string;
    longContext?: boolean;
    efforts: { id: string; name: string }[] | null;
  }[];
  efforts: { id: string; name: string }[];
  updatedAt: number;
};
