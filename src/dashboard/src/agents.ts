export const AGENTS_API_PATH = "/api/agents";

type AgentFeature = "accountRules" | "extraUsage" | "skills" | "hooks";

type AgentSignInView = {
  id: string;
  kind: "device" | "browser" | "token";
  help?: string;
  label?: string;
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
