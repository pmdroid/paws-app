import {
  createFakeAgentProvider,
  withSignIns,
  type AgentCredential,
  type AgentBrowserSignIn,
  type AgentDeviceSignIn,
  type AgentSignIn,
  type AgentTokenSignIn,
  type AgentWithSignIns,
} from "../src/plugins";
import { fakeInferenceProvider } from "../src/plugins/fake-inference-provider";
import { createProvider as anthropic } from "../packages/plugin-anthropic/src/plugin";
import { createClaudeProvider as claude } from "../packages/plugin-claude/src/plugin";
import { createCodexProvider as codex } from "../packages/plugin-codex/src/plugin";
import { createProvider as googleAiPlan } from "../packages/plugin-google-ai-plan/src/plugin";
import { createGoogleAiPlanProvider } from "../packages/plugin-google-ai-plan/src/google-ai-plan";
import { createProvider as openai } from "../packages/plugin-openai/src/plugin";
import { createOpencodeProvider as opencode } from "../packages/plugin-opencode/src/plugin";
import { createProvider as opencodeConsole } from "../packages/plugin-opencode-console/src/plugin";
import { createProvider as openrouter } from "../packages/plugin-openrouter/src/plugin";

type Rest<T extends (...args: never[]) => unknown> =
  Parameters<T> extends [unknown?, ...infer Plan] ? Plan : never;
type ClaudePlan = Rest<typeof anthropic>;
type ChatGptPlan = Rest<typeof openai>;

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
export { checkClaudeToken } from "../packages/plugin-anthropic/src/claude-plan";
export { GOOGLE_AI_PLAN_MODELS } from "../packages/plugin-google-ai-plan/src/google-ai-plan";
export { createGoogleAiPlanProvider, googleAiPlan as createGoogleAiPlanPlugin };

/* Why: An agent signs in through its provider's plugin, so a test gets both together. */
type With<Methods extends readonly AgentSignIn[]> = AgentWithSignIns & {
  signIns: { [Index in keyof Methods]: Methods[Index] & { provider: string } };
};
export const createClaudeProvider = (...plan: ClaudePlan) =>
  withSignIns(claude(), [anthropic(undefined, ...plan)]) as With<readonly [AgentTokenSignIn]>;
export const createCodexProvider = (...plan: ChatGptPlan) =>
  withSignIns(codex(), [openai(undefined, ...plan)]) as With<readonly [AgentDeviceSignIn]>;
export const createOpencodeProvider = (
  server?: string,
  now = Date.now,
  google = createGoogleAiPlanProvider({}, now),
  usageOrigin?: string,
) =>
  withSignIns(opencode(), [
    opencodeConsole(server, now, usageOrigin),
    googleAiPlan(google),
  ]) as With<readonly [AgentDeviceSignIn, AgentBrowserSignIn]>;

/* Why: The offline agent with its provider's sample plan, also under the name of one of Paws' own agents. */
export const fakeAgent = (name = "sample-agent", runner?: string) =>
  ({
    ...createFakeAgentProvider(name, runner),
    signIns: fakeInferenceProvider(name).signIns!.map((method) => ({
      ...method,
      provider: "example-inference",
    })),
  }) as unknown as With<readonly [AgentTokenSignIn]>;

/* Why: The offline agent whose provider has these sign-ins. */
export const agentWith = (name: string, ...methods: readonly AgentSignIn[]) =>
  withSignIns(createFakeAgentProvider(name), [
    {
      ...fakeInferenceProvider(),
      signIns: methods.map((method) => ({ ...method, agent: name })),
    },
  ]);

export const withUsage = <T extends AgentWithSignIns>(
  agent: T,
  usage: NonNullable<AgentSignIn["usage"]>,
): T => ({ ...agent, signIns: agent.signIns.map((method) => ({ ...method, usage })) });

/* Why: Claude, Codex and OpenCode as Paws runs them once they and their providers are installed. */
export function ownAgents(
  now = Date.now,
  check?: (token: string) => Promise<boolean>,
): AgentWithSignIns[] {
  return [
    createClaudeProvider(now, check),
    createCodexProvider(undefined, now),
    createOpencodeProvider(undefined, now),
  ];
}

export const ownInferenceProviders = () => [
  anthropic(),
  openai(),
  opencodeConsole(),
  googleAiPlan(),
  openrouter(),
];

export const ownAgent = (name: string, ...args: Parameters<typeof ownAgents>) =>
  ownAgents(...args).find(({ definition }) => definition.name === name)!;

export async function renewed(
  answer: ReturnType<AgentDeviceSignIn["refresh"]>,
): Promise<AgentCredential> {
  const next = await answer;
  if ("state" in next) throw new Error("The provider refused the refresh token");
  return next;
}
