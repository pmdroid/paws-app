import type { ReviewProgram } from "../closeout-spec";
export type { ReviewProgram };
import type { AgentSessionSupport } from "./agent-api";
import type { InferenceProtocol } from "./inference-api";

export type AgentRoute = Readonly<{
  provider: string;
  protocol: InferenceProtocol;
  baseUrl: string;
  model: string;
}>;

export type AgentLimit = Readonly<{ window: string; usedPercent: number; resetsAt: number | null }>;

export type AgentCliLogin = Readonly<{
  args: readonly string[];
  /* Security: The only sign-in variables that the login check passes on. */
  variables: readonly string[];
  /* Why: The names that the CLI reports, with what each means for Paws. */
  methods: Readonly<Record<string, "api_key" | "subscription" | "other">>;
}>;

export type AgentCliLimits = Readonly<{
  args: readonly string[];
  input: string;
  /* Invariant: `undefined` waits for the next message, `null` means there is no answer. */
  pick(message: Record<string, unknown>): unknown;
  read(answer: unknown): AgentLimit[];
  live(meta: Readonly<Record<string, unknown>>): AgentLimit[];
}>;

/* Why: A turn whose model comes from an inference provider and not from the agent's maker. */
export type AgentRouteSupport = Readonly<{
  protocols: readonly InferenceProtocol[];
  /* Security: Files of the repository that could send the provider's key somewhere else. A turn that finds one doesn't start. */
  refusedSettings: readonly string[];
  /* Why: Whether such a turn can also resume a session and review. */
  full: boolean;
  env(route: AgentRoute, key: string): Record<string, string>;
  /* Security: For an agent that hands its environment to each command. It gets the key in a private folder instead. */
  privateEnv:
    | ((
        route: AgentRoute,
        key: string,
        at: Readonly<{ folder: string; worktree: string }>,
      ) => Promise<Record<string, string>>)
    | null;
  /* Why: What such a session needs before its first prompt. One agent would otherwise ask the model for a title, and in another a restored session keeps the model it last ran with. */
  atStart: "set-title" | "select-model" | null;
  modelName(route: Readonly<{ model: string }>): string;
}>;

export type AgentTurnInput = Readonly<{
  runDirectory: string;
  /* Why: A private folder that the runner made for this turn. */
  turnHome: string | undefined;
  sourceEnv: Readonly<Record<string, string | undefined>>;
  networkAccess: boolean;
  /* Why: The checkout whose own hooks this turn runs. `null` for a turn that writes no code, such as a review. */
  hooksFrom: string | null;
  route: AgentRoute | undefined;
  /* Why: Closeout's check at the end of a turn. `blocks` is how often it may hold the turn. */
  stop: Readonly<{
    bunPath: string;
    scriptPath: string;
    timeout: number;
    blocks: number;
  }> | null;
}>;
export type AgentTurnStart = Readonly<{
  env: Record<string, string>;
  sessionMeta?: Record<string, unknown>;
}>;

/* Why: For an agent that keeps its sign-in and sessions in one database. Every turn gets its own. */
export type AgentDatabaseSupport = Readonly<{
  variable: string;
  /* Why: Inside the data folder, which is `.local/share` in a home. */
  file: string;
  settings: string;
  signInFile(home: string): string;
  /* Why: Starts the agent on a new database that gets a copy of the sign-in. */
  turnScript: string;
  place(
    home: string,
    migrate: () => Promise<void>,
    version: () => Promise<string | null>,
    databaseHome: string,
  ): Promise<boolean>;
  followRenewals(home: string, databaseHome: string, onError: (error: Error) => void): () => void;
  migrate(command: string, home: string, env: Record<string, string | undefined>): Promise<void>;
  readVersion(command: string, env?: Record<string, string | undefined>): Promise<string | null>;
  /* Why: The runner removes the sign-in before it reads the result of a turn, so it asks before the turn. */
  turn(home: string): {
    model(model: string | null): string | null;
    spentLimit(text: string | undefined, now: number): AgentLimit | null;
  };
}>;

/* Invariant: An account has one sign-in at a time: a file of `first`, the key file of Paws, or `stored`. That order says which one wins. */
export type AgentSignInFiles = Readonly<{
  first: readonly string[];
  stored: string;
  /* Why: A sign-in that the agent saved itself. Paws can send it, but not renew it. */
  own: string | null;
  /* Why: Settings that come with a sign-in and aren't one. They stay when the sign-in goes. */
  state: string | null;
  /* Security: Takes out the token that renews `own`. `null` means that the access has no end. */
  limitOwn: ((auth: unknown) => number | null) | null;
  /* Invariant: When the access in a file ends, or `null` for a key and for a sign-in that the agent renews. */
  expiresAt(path: string, text: string): number | null;
}>;

/* Why: What an agent answered when a turn failed. `code` and `data` are those of its JSON-RPC error. A review command gives only a `message`. */
export type AgentError = Readonly<{
  code: number | null;
  data: Readonly<Record<string, unknown>>;
  message: string;
  now: number;
}>;

/* Why: What a failure means for Paws:
 * "usage_limit" waits for `resetsAt`. `keyUsedUp` marks a key without credit, which no waiting fixes.
 * "signed_out" asks for a new sign-in.
 * "provider" means that the provider is overloaded or refuses this account or place.
 * "model_missing" means that the account can't use the model.
 * "context_too_long" and "refusal" end the turn, because another try gives the same answer.
 * "unknown" is tried again.
 */
export type AgentFailure =
  | Readonly<{ kind: "usage_limit"; resetsAt?: number; keyUsedUp?: true }>
  | Readonly<{
      kind:
        | "signed_out"
        | "provider"
        | "model_missing"
        | "context_too_long"
        | "refusal"
        | "unknown";
    }>;

/* Security: What one agent may use on a runner. It ships with the runner. An installed package can't bring its own. */
export interface AgentRunnerSide {
  label: string;
  /* Why: The provider whose prices and accounts apply when no route names another one. */
  maker: string;
  /* Why: What starts the agent. Without an installed launcher, `path` says whether PATH may answer, and `variable` can name another command. */
  program: Readonly<{ bin: string; path: boolean; variable: string | null }>;
  access: Readonly<{
    args: readonly string[];
    keyVariable: string;
    setupToken: Readonly<{ file: string; variable: string; pattern: RegExp }> | null;
    /* Security: Every variable that can hold a key or token. Their values are masked. */
    secretVariables: readonly string[];
    credentials: readonly string[];
    folders: readonly string[];
    /* Why: Variables that every session of this agent starts with. */
    sessionVariables: Readonly<Record<string, string>>;
    /* Why: The variable that tells the agent where its own folder is. */
    homeVariable: Readonly<{ name: string; folder: string }> | null;
    /* Why: `null` for an agent that keeps its sessions in a database. */
    sessions: string | null;
    /* Why: Whether every turn gets a home folder of its own, with links to the account's files. */
    turnHome: boolean;
  }>;
  signIn: AgentSignInFiles;
  /* Why: Folders that every account home has, and those of them that an issue VM moves to its disk. */
  homeFolders: readonly string[];
  diskFolders: readonly string[];
  database: AgentDatabaseSupport | null;
  route: AgentRouteSupport;
  cliLogin: AgentCliLogin | null;
  limits: AgentCliLimits | null;
  review: ReviewProgram | null;
  /* Why: Whether the agent runs Closeout's check at the end of a turn. */
  stopHook: boolean;
  /* Why: How long the rest of a reply can come after the agent ended its turn. */
  lateReplyMs: number | null;
  /* Invariant: The only place that reads the agent's own codes and words. Codes and data come first, words last. "unknown" is the right answer for anything else. */
  failureOf(error: AgentError): AgentFailure;
  startTurn(input: AgentTurnInput): Promise<AgentTurnStart>;
  session: AgentSessionSupport;
}
