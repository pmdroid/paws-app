import { agentLimit, type AgentLimit, type AgentRunnerSide } from "../../../src/plugins/api";
import { startCodexTurn } from "./run-home";
import { codexReview } from "./review";
import { codexSession } from "./session";

const AUTH_FILE = ".codex/auth.json";

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function accessEnd(token: unknown): number | null {
  const payload = typeof token === "string" ? token.split(".")[1] : undefined;
  if (!payload) return null;
  const end = record(json(Buffer.from(payload, "base64url").toString()))?.exp;
  return typeof end === "number" && Number.isFinite(end) && end > 0 ? end * 1000 : null;
}

function windowName(minutes: number): string {
  if (minutes === 7 * 24 * 60) return "Weekly";
  if (minutes % (24 * 60) === 0) return `${minutes / (24 * 60)}-day`;
  return `${Math.round(minutes / 60)}-hour`;
}

function usageLimits(result: unknown): AgentLimit[] {
  const limits = record(record(result)?.rateLimits);
  return [limits?.primary, limits?.secondary].flatMap((value) => {
    const entry = record(value);
    if (
      typeof entry?.usedPercent !== "number" ||
      !Number.isFinite(entry.usedPercent) ||
      typeof entry.windowDurationMins !== "number" ||
      entry.windowDurationMins <= 0
    )
      return [];
    return [agentLimit(windowName(entry.windowDurationMins), entry.usedPercent, entry.resetsAt)];
  });
}

export const codexRunner = {
  label: "Codex",
  maker: "openai",
  program: { bin: "codex-acp", path: false, variable: "PAWS_CODEX_ACP" },
  access: {
    args: [],
    keyVariable: "OPENAI_API_KEY",
    setupToken: null,
    secretVariables: ["OPENAI_API_KEY"],
    credentials: [AUTH_FILE],
    folders: [".codex"],
    sessionVariables: { INITIAL_AGENT_MODE: "workspace-write" },
    homeVariable: { name: "CODEX_HOME", folder: ".codex" },
    sessions: ".codex/sessions",
    turnHome: true,
  },
  signIn: {
    first: [],
    stored: AUTH_FILE,
    own: null,
    state: null,
    limitOwn: null,
    expiresAt(path, text) {
      if (path !== AUTH_FILE) return null;
      const auth = record(json(text));
      if (!auth) throw new Error("Invalid Codex sign-in");
      const tokens = record(auth.tokens);
      if (tokens?.refresh_token !== "") return null;
      const expires = accessEnd(tokens.access_token);
      if (expires === null) throw new Error("Missing access token expiry");
      return expires;
    },
  },
  homeFolders: [".codex", ".codex/sessions"],
  diskFolders: [".codex/sessions", ".codex/log"],
  database: null,
  route: {
    protocols: ["openai-responses"],
    refusedSettings: [".codex/config.toml", ".codex/hooks.json", ".codex/agents"],
    full: false,
    env: (_route, key) => ({ OPENAI_API_KEY: key }),
    privateEnv: null,
    atStart: "set-title",
    modelName: ({ model }) => model,
  },
  cliLogin: { args: ["login", "status"], variables: ["OPENAI_API_KEY"], methods: {} },
  limits: {
    args: ["app-server"],
    input: [
      { id: 1, method: "initialize", params: { clientInfo: { name: "paws", version: "0" } } },
      { method: "initialized" },
      { id: 2, method: "account/rateLimits/read" },
    ]
      .map((message) => `${JSON.stringify(message)}\n`)
      .join(""),
    pick: (message) => (message.id === 2 ? (message.result ?? null) : undefined),
    read: usageLimits,
    live: () => [],
  },
  skillFolder: ".codex/skills",
  review: codexReview,
  hooks: {
    editMatcher: "apply_patch|Edit|Write",
    skillHome: { base: null, fallback: ".agents" },
  },
  lateReplyMs: null,
  limitError: (data) => data.codexErrorInfo === "usageLimitExceeded",
  startTurn: startCodexTurn,
  session: codexSession,
} satisfies AgentRunnerSide;
