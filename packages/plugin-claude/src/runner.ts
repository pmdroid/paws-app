import { agentLimit, type AgentLimit, type AgentRunnerSide } from "../../../src/plugins/api";
import { claudeReview } from "./review";
import { claudeSession } from "./session";
import { startClaudeTurn } from "./start-turn";

const BROWSER_FILE = ".claude/.credentials.json";
const SETUP_TOKEN_FILE = ".claude/paws-oauth.json";
const LIVE_WINDOWS = { five_hour: "5-hour", seven_day: "Weekly" };
const USAGE_WINDOWS = { session: "5-hour", weekly_all: "Weekly" };

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const positive = (value: unknown) => (finite(value) && value > 0 ? value : null);

function liveLimits(meta: Readonly<Record<string, unknown>>): AgentLimit[] {
  const info = record(meta["_claude/rateLimit"]);
  const windows = record(info?.unifiedWindows) ?? {
    ...(typeof info?.rateLimitType === "string" ? { [info.rateLimitType]: info } : {}),
  };
  return Object.entries(LIVE_WINDOWS).flatMap(([key, label]) => {
    const entry = record(windows[key]);
    return finite(entry?.utilization)
      ? [agentLimit(label, entry.utilization * 100, entry.resetsAt)]
      : [];
  });
}

function usageLimits(report: unknown): AgentLimit[] {
  const limits = record(report)?.limits;
  if (!Array.isArray(limits)) return [];
  return Object.entries(USAGE_WINDOWS).flatMap(([kind, label]) => {
    const entry = limits.map(record).find((value) => value?.kind === kind);
    if (!finite(entry?.percent)) return [];
    const resetsAt =
      typeof entry.resets_at === "string" ? Date.parse(entry.resets_at) / 1000 : null;
    return [agentLimit(label, entry.percent, resetsAt)];
  });
}

export const claudeRunner = {
  label: "Claude",
  maker: "anthropic",
  program: { bin: "claude-agent-acp", path: false, variable: "PAWS_CLAUDE_ACP" },
  access: {
    args: [],
    keyVariable: "ANTHROPIC_API_KEY",
    setupToken: {
      file: SETUP_TOKEN_FILE,
      variable: "CLAUDE_CODE_OAUTH_TOKEN",
      pattern: /^sk-ant-oat01-[A-Za-z0-9_-]+$/,
    },
    secretVariables: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN"],
    credentials: [BROWSER_FILE],
    folders: [".claude"],
    sessionVariables: {},
    homeVariable: { name: "CLAUDE_CONFIG_DIR", folder: ".claude" },
    sessions: ".claude/projects",
    turnHome: false,
  },
  signIn: {
    first: [SETUP_TOKEN_FILE],
    stored: BROWSER_FILE,
    own: BROWSER_FILE,
    state: ".claude/.claude.json",
    limitOwn(auth) {
      const oauth = record(record(auth)?.claudeAiOauth);
      if (oauth) oauth.refreshToken = null;
      return positive(oauth?.expiresAt) ?? 0;
    },
    expiresAt: () => null,
  },
  homeFolders: [".claude"],
  diskFolders: [".claude/projects", ".claude/todos", ".claude/shell-snapshots"],
  database: null,
  route: {
    protocols: ["anthropic-messages"],
    refusedSettings: [
      ".claude/settings.json",
      ".claude/settings.local.json",
      ".claude/agents",
      ".mcp.json",
    ],
    full: false,
    env: ({ baseUrl, model }, key) => ({
      ANTHROPIC_AUTH_TOKEN: key,
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_MODEL: model,
      ANTHROPIC_DEFAULT_MODEL: model,
      ANTHROPIC_DEFAULT_FABLE_MODEL: model,
      ANTHROPIC_DEFAULT_OPUS_MODEL: model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
      CLAUDE_CODE_SUBAGENT_MODEL: model,
      CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
    }),
    privateEnv: null,
    atStart: null,
    modelName: ({ model }) => model,
  },
  cliLogin: {
    args: ["auth", "status"],
    variables: ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"],
    methods: {
      none: "other",
      "claude.ai": "subscription",
      oauth_token: "subscription",
      api_key: "api_key",
      api_key_helper: "api_key",
      third_party: "other",
    },
  },
  limits: {
    // Why: `/usage` is a local command, so it spends no tokens.
    args: [
      "-p",
      "/usage",
      "--output-format",
      "stream-json",
      "--verbose",
      "--no-session-persistence",
    ],
    input: "",
    pick(message) {
      const report = record(message.usage_report);
      if (report) return report.rate_limits ?? null;
      return message.type === "result" ? null : undefined;
    },
    read: usageLimits,
    live: liveLimits,
  },
  skillFolder: ".claude/skills",
  review: claudeReview,
  hooks: {
    editMatcher: "Edit|Write|MultiEdit|NotebookEdit",
    skillHome: { base: "CLAUDE_CONFIG_DIR", fallback: ".claude" },
  },
  lateReplyMs: null,
  limitError: null,
  startTurn: startClaudeTurn,
  session: claudeSession,
} satisfies AgentRunnerSide;
