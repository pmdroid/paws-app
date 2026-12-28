export const AGENTS_API_PATH = "/api/agents";

type AgentFeature = "accountRules" | "sharedKeys" | "extraUsage" | "skills" | "hooks";

type AgentSignInView = {
  id: string;
  kind: "device" | "browser" | "token" | "api-key";
  billing: "subscription" | "api_key";
  vendor?: string;
  help?: string;
};

export type InstalledAgent = {
  id: string;
  label: string;
  signIns: AgentSignInView[];
  models?: { id: string; label: string; efforts: string[] }[];
  supports: Record<AgentFeature, boolean>;
};

export type InstalledAgentsResponse = { admin: boolean; agents: InstalledAgent[] };
