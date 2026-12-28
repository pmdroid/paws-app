import type { AgentCredential, AgentDeviceSignIn, AgentProvider } from "../src/plugins";
import { createClaudeProvider } from "../packages/plugin-claude/src/plugin";
import { createCodexProvider } from "../packages/plugin-codex/src/plugin";
import { createOpencodeProvider } from "../packages/plugin-opencode/src/plugin";

/* Why: Paws ships none of these plugins, so tests take them from their packages' source. */
export {
  createJiraIssueSource,
  jiraIssueSourceDefinition,
  JIRA_DELIVERY_HEADER,
  JIRA_SIGNATURE_HEADER,
  type JiraIssueSourceOptions,
} from "../packages/plugin-jira/src/plugin";
export {
  githubIssuesDefinition,
  githubIssuesTracker,
} from "../packages/plugin-github-issues/src/plugin";
export { gitHub } from "../packages/plugin-github/src";
export { createHootApp } from "../packages/plugin-hoot/src/plugin";
export { parquetExporter } from "../packages/plugin-cost-export/src/plugin";
export {
  createOpenTelemetryExporter,
  type ExporterConfig,
  type ExporterLoaders,
  type ExporterSet,
} from "../packages/plugin-opentelemetry/src/plugin";
export { checkClaudeToken } from "../packages/plugin-claude/src/plugin";
export {
  createGoogleAiPlanProvider,
  GOOGLE_AI_PLAN_MODELS,
} from "../packages/plugin-opencode/src/google-ai-plan";
export { createClaudeProvider, createCodexProvider, createOpencodeProvider };

/* Why: Claude, Codex and OpenCode as Paws runs them once their packages are installed. */
export function ownAgents(
  now = Date.now,
  check?: (token: string) => Promise<boolean>,
  request?: (url: string, init?: RequestInit) => Promise<Response>,
): AgentProvider[] {
  return [
    createClaudeProvider(now, check, request),
    createCodexProvider(undefined, now, request),
    createOpencodeProvider(undefined, now, request),
  ];
}

export const ownAgent = (name: string, ...args: Parameters<typeof ownAgents>) =>
  ownAgents(...args).find(({ definition }) => definition.name === name)!;

export async function renewed(
  answer: ReturnType<AgentDeviceSignIn["refresh"]>,
): Promise<AgentCredential> {
  const next = await answer;
  if ("state" in next) throw new Error("The provider refused the refresh token");
  return next;
}
