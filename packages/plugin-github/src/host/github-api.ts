import {
  GitHubHttpError,
  GitHubTokenError,
  githubRateLimitResetAt,
  gitHubReadFault,
  type GitHubResponse,
} from "../host-fault";
import { journalCaught } from "../runtime";
import { z } from "zod";
import {
  createAppTokenProvider,
  failedAnswer,
  gitHubAppBot,
  repoApiPath,
  splitRepository,
  TreeTooLargeError,
  type GitHubBinding,
  type GitHubClient,
  type GitHubTokenProvider,
  type TokenPurpose,
} from "../github";
import type {
  CodeHostContext,
  HostAnswer,
  HostCall,
  HostConnection,
  Known,
  RepositoryId,
} from "../../../../src/plugins/api";

const settingsSchema = z.object({ appId: z.string().regex(/^\d+$/) });
const detailsSchema = z.object({
  installationId: z.string().regex(/^\d+$/),
  /* Why: Set when the connection was made with another app than the one of today. */
  appId: z.string().regex(/^\d+$/).optional(),
});
const ownAppSchema = z.object({ privateKeyPem: z.string() });
const PAGE_SIZE = 100;
const MAX_PAGES = 30;

type Method = Parameters<GitHubClient["request"]>[0]["method"];

/* Invariant: One repository, signed in once for one call. */
export type SignedIn = {
  client: GitHubClient;
  owner: string;
  repo: string;
  token: string;
  /* Invariant: The app that made `token`. Empty when the sign-in names none. */
  appId: string;
  tokenProvider: GitHubTokenProvider;
  signal?: AbortSignal;
  send(method: Method, suffix: string, body?: unknown, as?: string): Promise<GitHubResponse>;
  /* Invariant: Throws for every other status, so a refusal never reads as an empty answer. */
  get<T>(suffix: string, schema: z.ZodType<T>): Promise<T>;
  pages<T>(suffix: string, schema: z.ZodType<T>): Promise<T[]>;
};

export function parsed<T>(response: GitHubResponse, schema: z.ZodType<T>, what: string): T {
  if (response.status !== 200 && response.status !== 201) throw new GitHubHttpError(response);
  const read = schema.safeParse(response.body);
  if (!read.success) throw new Error(`GitHub's answer for ${what} can't be read.`);
  return read.data;
}

/* Why: The app's ID and key belong to the whole Paws, the installation to one connection. */
export function gitHubAccount(
  context: CodeHostContext,
  connection: HostConnection,
  client: GitHubClient,
) {
  const app = async () => {
    const details = detailsSchema.safeParse(connection.details);
    const own = details.data?.appId;
    const settings = settingsSchema.safeParse(
      own ? { appId: own } : await context.shared.settings(),
    );
    const privateKeyPem = own
      ? ownAppSchema.safeParse(
          JSON.parse((await context.connections.secret(connection.id)) ?? "null"),
        ).data?.privateKeyPem
      : await context.shared.secret("private-key");
    if (!settings.success || !details.success || !privateKeyPem)
      throw new GitHubTokenError("The GitHub App isn't connected.");
    return {
      client,
      ...settings.data,
      installationId: details.data.installationId,
      privateKeyPem,
    };
  };
  const provider = async (repository: Repository, access?: "read") =>
    createAppTokenProvider({
      ...(await app()),
      owner: repository.owner,
      repo: repository.repo,
      now: () => new Date(context.now()),
      ...(access ? { access } : {}),
    });
  return {
    ...signedInAccount({ app, provider }),
    provider,
    bot: async (repository: Repository) => {
      const { appId, privateKeyPem } = await app();
      const token = await (await provider(repository, "read")).tokenFor("pr");
      return gitHubAppBot({ client, appId, privateKeyPem, token });
    },
  };
}

// Why: Paws' own sign-in may hold no app data, so only the calls that need the app ask for it.
export function boundGitHubAccount(binding: GitHubBinding): GitHubAccount {
  return signedInAccount({
    app: async () => binding,
    provider: async (repository) =>
      binding.tokenProvider ?? createAppTokenProvider({ ...binding, ...repository }),
  });
}

type Repository = { owner: string; repo: string };

export type GitHubAccount = {
  app(): Promise<Omit<GitHubBinding, "tokenProvider">>;
  provider(repository: Repository): Promise<GitHubTokenProvider>;
  signIn(repository: RepositoryId, call?: HostCall, purpose?: TokenPurpose): Promise<SignedIn>;
};

function signedInAccount({
  app,
  provider,
}: Pick<GitHubAccount, "app" | "provider">): GitHubAccount {
  return {
    app,
    provider,
    async signIn(repository, { signal } = {}, purpose = "merge") {
      signal?.throwIfAborted();
      const { owner, repo } = splitRepository(repository);
      const { client, appId: boundApp } = await app();
      const tokens = await provider({ owner, repo });
      const { token, appId } = tokens.signIn
        ? await tokens.signIn(purpose, signal)
        : { token: await tokens.tokenFor(purpose, signal), appId: boundApp };
      const send: SignedIn["send"] = (method, suffix, body, as = token) =>
        client.request({
          method,
          path: repoApiPath(owner, repo, suffix),
          token: as,
          ...(body === undefined ? {} : { body }),
          ...(signal ? { signal } : {}),
        });
      const get: SignedIn["get"] = async (suffix, schema) =>
        parsed(await send("GET", suffix), schema, suffix);
      return {
        client,
        owner,
        repo,
        token,
        appId,
        tokenProvider: { mode: "app", tokenFor: async () => token },
        ...(signal ? { signal } : {}),
        send,
        get,
        async pages(suffix, schema) {
          const all: z.infer<typeof schema>[] = [];
          for (let page = 1; page <= MAX_PAGES; page++) {
            const separator = suffix.includes("?") ? "&" : "?";
            const path = `${suffix}${separator}per_page=${PAGE_SIZE}&page=${page}`;
            const entries = await get(path, z.array(schema));
            all.push(...entries);
            if (entries.length < PAGE_SIZE) return all;
          }
          throw new Error(`GitHub has more pages of ${suffix} than Paws reads.`);
        },
      };
    },
  };
}
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/* Why: GitHub would never take it, so nobody should try it again. */
export class Refusal extends Error {}

// Why: GitHub asks for a wait of at least a minute when a secondary rate limit names no time.
const UNTIMED_LIMIT_MS = 60_000;

type Failed = Exclude<HostAnswer<never>, { state: "ready" }>;

export function gitHubFailure(error: unknown, now: number): Failed {
  const failed = failedAnswer(error, now);
  if (failed?.state === "unavailable" && failed.retryAt === undefined)
    return gitHubReadFault(error)?.code === "rate_limited"
      ? { ...failed, retryAt: now + UNTIMED_LIMIT_MS }
      : failed;
  if (failed) return failed;
  if (error instanceof TreeTooLargeError || error instanceof Refusal)
    return { state: "refused", message: error.message };
  journalCaught(error, "code-host.github", null);
  return { state: "unavailable", message: errorText(error) };
}

export async function answered<T>(
  now: () => number,
  call: HostCall | undefined,
  read: () => Promise<T>,
): Promise<HostAnswer<T>> {
  try {
    return { state: "ready", value: await read() };
  } catch (error) {
    call?.signal?.throwIfAborted();
    return gitHubFailure(error, now());
  }
}

/* Invariant: No answer, a broken answer and `null` are all unknown. */
export async function knownOr<T>(
  now: () => number,
  call: HostCall | undefined,
  what: string,
  read: () => Promise<T | null>,
): Promise<Known<T>> {
  try {
    const value = await read();
    return value === null ? unknown(`GitHub didn't show ${what}.`) : { known: true, value };
  } catch (error) {
    call?.signal?.throwIfAborted();
    journalCaught(error, "code-host.github.read", null);
    const retryAt = githubRateLimitResetAt(error, now());
    const reason = `GitHub didn't show ${what}: ${errorText(error)}`;
    return { known: false, reason, ...(retryAt === null ? {} : { retryAt }) };
  }
}

export const unknown = (reason: string) => ({ known: false, reason }) as const;
