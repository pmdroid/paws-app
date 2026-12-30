import { GitHubTokenError } from "../host-fault";
import { z } from "zod";
import {
  createFetchGitHubClient,
  createGitHubRepositoryAccess,
  listAppRepositories,
  readBranchTip,
  readCommitChecks,
  readTree,
  repositoryGet,
  type GitHubBinding,
  type GitHubClient,
} from "../github";
import {
  definePlugin,
  PLUGIN_API_VERSION,
  pluginSettings,
  type CodeHost,
  type CodeHostPlugin,
} from "../../../../src/plugins/api";
import {
  answered,
  boundGitHubAccount,
  gitHubAccount,
  knownOr,
  Refusal,
  type GitHubAccount,
} from "./github-api";
import { GITHUB_ADDRESSES } from "./github-addresses";
import { gitHubChanges } from "./github-changes";
import { gitHubHealth } from "./github-health";
import { gitHubParts } from "./github-parts";
import { createGitHubRepositorySetup } from "./github-repository-setup";
import { gitHubRuns } from "./github-runs";
import { gitHubState, hostChecks } from "./github-state";
import { GITHUB_TEXTS } from "./github-texts";
import { gitHubWebhook } from "./github-webhook";

const LINK = { kind: "connect", scope: "member" } as const;
const CREDIT =
  "Paws then names you in public, with your GitHub name and login, on the commits and pull requests of work that you start.";

const settings = pluginSettings({
  schemaVersion: 1,
  scope: "workspace",
  values: z.strictObject({
    pullRequestsAsMember: z.boolean().default(false).meta({
      title: "Open pull requests as me",
      description:
        "Paws keeps your GitHub authorization for it. Save this before you link your account, or link it again.",
      scope: "member",
    }),
  }),
  // Why: GitHub needs it in the GitHub App's webhook settings.
  copy: [{ id: "webhook-url", label: "Webhook URL" }],
  actions: [
    { ...LINK, id: "link", label: "Link GitHub account", when: "disconnected", confirm: CREDIT },
    { ...LINK, id: "relink", label: "Link again", when: "connected", confirm: CREDIT },
    {
      id: "unlink",
      label: "Unlink GitHub account",
      kind: "run",
      scope: "member",
      when: "connected",
      confirm: "Paws stops naming you on commits and pull requests, and opens none as you.",
    },
  ],
});

const definition = definePlugin({
  kind: "code-host",
  name: "github",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.2.1",
  needs: [],
  hosts: ["github.com"],
  settings,
});

const repositorySchema = z.object({ default_branch: z.string() });
const blobSchema = z.object({ content: z.string(), encoding: z.literal("base64") });

type RepositoryAccess = Pick<CodeHost, "gitAccess" | "bot" | "agentRead">;
type HostOptions = Readonly<{ now: () => number; sleep?: (ms: number) => Promise<void> }>;

export function createGitHubCodeHost(
  options: {
    client?: GitHubClient;
    sleep?: (ms: number) => Promise<void>;
    /* Invariant: Answers GitHub's setup pages and callbacks, null for every other address. */
    setup?: (request: Request) => Promise<Response | null>;
  } = {},
): CodeHostPlugin {
  const client = options.client ?? createFetchGitHubClient((url, init) => fetch(url, init));
  return {
    definition,
    label: "GitHub",
    addresses: GITHUB_ADDRESSES,
    texts: GITHUB_TEXTS,
    repositorySetup: createGitHubRepositorySetup(),
    // Security: Paws answers the buttons for a person's account, so their authorization never gets here.
    runAction: async () => ({ kind: "message", text: "Paws links GitHub accounts itself." }),
    connect: async (_context, request) => (await options.setup?.(request)) ?? null,
    webhook: gitHubWebhook,
    disconnect: (context, connection) => context.connections.remove(connection.id),
    host(context, connection) {
      const now = () => context.now();
      const account = gitHubAccount(context, connection, client);
      const access = createGitHubRepositoryAccess({
        now,
        account: (repository, mode) => ({
          signIn: async (purpose, signal) =>
            (await account.provider(repository, mode === "read" ? mode : undefined)).signIn(
              purpose,
              signal,
            ),
          botIdentity: () => account.bot(repository),
          connection: async () => {
            const { appId, installationId } = await account.app();
            return `${appId}/${installationId}`;
          },
        }),
      });
      return {
        ...gitHubHost(account, access, { now, ...options }),
        health: (call) => {
          const [repository] = connection.repositories;
          return gitHubHealth(account, client, { repository, now: new Date(now()) }, call);
        },
      };
    },
  };
}

/* Why: Until Paws connects its GitHub App through the plugin, the sign-in comes from the app that
 * Paws already has.
 */
export function boundGitHubHost(
  binding: GitHubBinding,
  access: RepositoryAccess,
  options: Partial<HostOptions> = {},
): CodeHost {
  return gitHubHost(boundGitHubAccount(binding), access, { now: () => Date.now(), ...options });
}

/* Invariant: Calls Paws' own GitHub code and changes none of its rules. */
function gitHubHost(
  account: GitHubAccount,
  access: RepositoryAccess,
  { now, sleep }: HostOptions,
): CodeHost {
  return {
    ...access,
    repositories: (call) =>
      answered(now, call, async () => {
        const app = { ...(await account.app()), now: new Date(now()), ...call };
        const listed = await listAppRepositories(app).catch((error: unknown) => {
          // Why: The app was removed from the account, so only connecting it again helps.
          if (error instanceof GitHubTokenError && error.status === 404)
            throw new Refusal("The GitHub App isn't installed on this account any more.");
          throw error;
        });
        return listed.map((repository) => ({
          id: `${repository.owner}/${repository.repo}`,
          defaultBranch: repository.defaultBranch,
          private: repository.private === true,
          ...(repository.description ? { description: repository.description } : {}),
        }));
      }),
    files: {
      async resolve(repository, ref, call) {
        const answer = await answered(now, call, async () => {
          const repo = await account.signIn(repository, call);
          const branch = ref ?? (await repo.get("", repositorySchema)).default_branch;
          return { branch, commit: await readBranchTip({ ...repo, branch }) };
        });
        if (answer.state !== "ready") return answer;
        const { branch, commit } = answer.value;
        return commit === null
          ? { state: "refused", message: `${repository} has no branch ${branch}.` }
          : { state: "ready", value: { commit } };
      },
      list: (repository, commit, call) =>
        answered(now, call, async () => {
          const repo = await account.signIn(repository, call);
          const tree = await readTree(repositoryGet(repo), commit);
          // Why: A submodule has no size and no content here.
          return tree.flatMap(({ path, object, size }) =>
            size === undefined ? [] : [{ path, object, size }],
          );
        }),
      read: (repository, _commit, file, call) =>
        answered(now, call, async () => {
          const repo = await account.signIn(repository, call);
          const path = `/git/blobs/${encodeURIComponent(file.object)}`;
          const blob = await repo.get(path, blobSchema);
          return new Uint8Array(Buffer.from(blob.content, "base64"));
        }),
    },
    changes: gitHubChanges(account, now),
    checks: (repository, commit, call) =>
      knownOr(now, call, "the checks", async () => {
        const checks = await readCommitChecks({
          ...(await account.signIn(repository, call)),
          commit,
        });
        return checks && hostChecks(checks);
      }),
    ...gitHubState(account, now, sleep),
    ...gitHubParts(account, now, sleep),
    ...gitHubRuns(account, now),
  };
}
