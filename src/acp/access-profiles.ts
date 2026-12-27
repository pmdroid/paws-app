import { OPENCODE_AGENT_ARGS } from "./adapters";

/* Security: These limits ship with the runner. A package is matched to them by its reserved agent
 * ID and cannot add a variable, a folder or an argument.
 */
const profiles = {
  claude: {
    args: [],
    keyVariable: "ANTHROPIC_API_KEY",
    openRouterKeyVariable: "ANTHROPIC_AUTH_TOKEN",
    oauthVariable: "CLAUDE_CODE_OAUTH_TOKEN",
    credentials: [".claude/.credentials.json"],
    folders: [".claude"],
    sessions: ".claude/projects",
  },
  codex: {
    args: [],
    keyVariable: "OPENAI_API_KEY",
    oauthVariable: null,
    credentials: [".codex/auth.json"],
    folders: [".codex"],
    sessions: ".codex/sessions",
  },
  opencode: {
    args: OPENCODE_AGENT_ARGS,
    keyVariable: "OPENROUTER_API_KEY",
    oauthVariable: null,
    credentials: [
      ".paws/opencode-credential.json",
      ".paws/opencode-google-ai-plan.json",
      ".local/share/opencode/auth.json",
    ],
    folders: [".local/share/opencode", ".config/opencode"],
    // Why: OpenCode keeps its sessions in a database, which gets a private folder instead.
    sessions: null,
  },
} as const;

type Profiles = typeof profiles;
export type AgentCredentialPath = Profiles[keyof Profiles]["credentials"][number];

export const ACCOUNT_SECRET_VARIABLES = [
  ...Object.values(profiles).map((profile) => profile.keyVariable),
  profiles.claude.oauthVariable,
  profiles.claude.openRouterKeyVariable,
];

export function agentAccessProfile(agent: string): Profiles[keyof Profiles] | undefined {
  return Object.hasOwn(profiles, agent) ? profiles[agent as keyof Profiles] : undefined;
}

// Invariant: Every known agent's folders stay private, whether or not it is installed.
export const AGENT_PRIVATE_FOLDERS: readonly string[] = [
  ".paws",
  ...Object.values(profiles).flatMap((profile) => profile.folders),
];
