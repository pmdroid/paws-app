import type {
  CodeHost,
  CodeHostPlugin,
  RepositoryBinding,
  RepositoryAccess,
  RepositoryPermission,
  AppBotIdentity,
} from "./code-host-api";
import type { IssueWebhookRequest } from "./api";
import type { RepositoryHost } from "./repository-host";
import type { GitExec } from "../git";
export type { GitExec } from "../git";
export type * from "./repository-host";

type Labels = Readonly<Record<string, string>>;

export interface CodeHostRuntime {
  log(line: string): void;
  caught(error: unknown, operation: string, itemId: string | null, expected?: string): void;
  count(name: string, labels: Labels, by?: number): void;
  duration(name: string, labels: Labels, ms: number): void;
  gauge(name: string, labels: Labels, value: number): void;
  caller<T>(name: string, run: () => T): T;
  callerName(): string | undefined;
  readinessRead<T>(head: string, read: () => T): T;
  gitTempDirectory(prefix: string): Promise<string>;
  defaultGitExec(bin?: string): GitExec;
  /* Invariant: A host and a plugin pushing to the same repository share one publication queue. */
  publicationExec(
    gitExec: GitExec,
    credential: { path: string; token: string } | undefined,
    sleep: ((ms: number) => Promise<void>) | undefined,
    scrub: (text: string) => string,
  ): GitExec;
}

type ResolveApp = (repository: string) => Promise<CodeHostApp>;
type Repository = Pick<RepositoryBinding, "owner" | "repo">;
type Access = "read" | "write";
type Commits = {
  ref(name: string, signal: AbortSignal): Promise<string | null>;
  contains(tip: string, sha: string, signal: AbortSignal): Promise<boolean>;
  commit(sha: string, signal: AbortSignal): Promise<{ subject: string; parents: string[] }>;
};

type SourceRepository = {
  name: string;
  defaultBranch(signal: AbortSignal): Promise<string>;
  missing(
    base: string,
    branch: string,
    signal: AbortSignal,
  ): Promise<{ count: number; committedAt: number[] } | null>;
  contains(base: string, sha: string, signal: AbortSignal): Promise<boolean>;
  latestRelease(signal: AbortSignal): Promise<{ version: string; publishedAt: number } | null>;
};

export interface CodeHostAccess {
  access: RepositoryAccess &
    Pick<CodeHost, "agentRead"> &
    Required<Pick<CodeHost, "agentReadToken">>;
  accessWith(resolve: ResolveApp): RepositoryAccess;
  installed(repository: string, mode: Access, signal: AbortSignal): Promise<boolean>;
  token(repository: Repository, mode: Access): Promise<string>;
  botIdentity(repository: Repository): Promise<AppBotIdentity>;
  host(repository: RepositoryBinding, mode: Access): CodeHost;
  repository(repository: RepositoryBinding): RepositoryHost;
  canReach(repository: Repository, mode: Access, signal: AbortSignal): Promise<boolean>;
  memberPermission(repository: Repository, login: string): Promise<RepositoryPermission>;
  commits(repository: Repository): Commits;
  source(repository: Repository): SourceRepository;
  releases(
    locate: (name: string) => Repository | null,
  ): (name: string, mergeSha: string, signal?: AbortSignal) => Promise<string | null>;
  requiringUpToDate(repositories: readonly Repository[], signal: AbortSignal): Promise<string[]>;
  installationForRepository(repository: string): Promise<string | null>;
  revokeToken(token: string): Promise<void>;
}

export interface CodeHostParts {
  plugin(options: { setup?: (request: Request) => Promise<Response | null> }): CodeHostPlugin;
  connect(options: { resolve: ResolveApp; host: CodeHostRuntime }): CodeHostAccess;
  setup(): GitHubSetupCalls;
  issues(): GitHubIssueCalls;
  delivery(request: IssueWebhookRequest): {
    deliveryId: string;
    event: string;
    payload: string;
    body?: unknown;
  };
}

export type CodeHostApp = {
  appId: string;
  clientId: string;
  privateKeyPem: string;
  installationId?: string | null;
};

/* Invariant: What the setup pages ask the code host. The code host's own code answers it. */
export type GitHubSetupCalls = {
  /* Invariant: What the app has to be registered with. */
  permissions: Readonly<Record<string, string>>;
  events: readonly string[];
  registration(
    app: Pick<CodeHostApp, "appId" | "privateKeyPem">,
    signal: AbortSignal,
  ): Promise<{ appId: string; clientId: string | null }>;
  saveWebhookSecret(app: CodeHostApp, secret: string, signal: AbortSignal): Promise<boolean>;
  discover(
    app: CodeHostApp,
    repositories: readonly string[],
    signal: AbortSignal,
  ): Promise<{
    installationId: string | null;
    installationUrl: string;
    installed: boolean;
    permissions: boolean;
  }>;
  /* Invariant: Null when every repository passed, else the first one that didn't and why. */
  verify(
    app: CodeHostApp & { installationId: string },
    repositories: readonly string[],
    userToken: string | null,
    signal: AbortSignal,
  ): Promise<{ reason: "installation" | "read" | "token"; repository: string } | null>;
  choices(
    app: CodeHostApp,
    userToken: string,
    selected: string | null,
    signal: AbortSignal,
  ): Promise<{
    installations: { id: string; account: string; missingPermissions: string[] }[];
    installationId: string | null;
    repositories: { repository: string; private: boolean }[];
    missingPermissions: string[];
  }>;
  check(
    resolve: (repository: string) => Promise<CodeHostApp>,
  ): (repository: string, access: "read" | "write", signal: AbortSignal) => Promise<boolean>;
};

export type GitHubIssueApp = { appId: string; privateKeyPem: string; installationId: string };
type Answer = { status: number; body: unknown };

/* Invariant: What the GitHub Issues tracker asks GitHub. The code host's own code answers it. */
export type GitHubIssueCalls = {
  /* Security: Asks as the App itself, the other request as the App's installation. */
  installation(app: GitHubIssueApp, repository: string, signal: AbortSignal): Promise<Answer>;
  request(
    app: GitHubIssueApp,
    repository: string,
    input: {
      method: "GET" | "POST" | "DELETE" | "PATCH";
      path: string;
      body?: unknown;
      signal?: AbortSignal;
    },
  ): Promise<Answer>;
  signed(body: Uint8Array, signature: string, secret: string): boolean;
};
