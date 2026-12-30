export const AGENTS_API_PATH = "/api/agents";

type AgentFeature = "accountRules" | "extraUsage" | "hooks" | "review";

/* Why: The plugin writes this text, and the page only draws it. */
export type OptionText = {
  label: string;
  description: string;
  link: { label: string; url: string };
};

export type AgentSignInView = OptionText & {
  id: string;
  provider?: string;
  kind: "device" | "browser" | "token";
  notice?: { text: string; url: string };
};

export type InstalledAgent = {
  id: string;
  label: string;
  signIns: AgentSignInView[];
  models?: { id: string; label: string; efforts: string[] }[];
  supports: Record<AgentFeature, boolean>;
};

export type InstalledAgentsResponse = { admin: boolean; agents: InstalledAgent[] };
