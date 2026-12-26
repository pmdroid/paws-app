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
import { definePlugin, PLUGIN_API_VERSION, type CodeHost, type CodeHostPlugin } from "../plugins";
import {
  answered,
  boundGitHubAccount,
  gitHubAccount,
  knownOr,
  type GitHubAccount,
} from "./github-api";
import { gitHubChanges } from "./github-changes";
import { gitHubParts } from "./github-parts";
import { gitHubRuns } from "./github-runs";
import { gitHubState, hostChecks } from "./github-state";

const definition = definePlugin({
  kind: "code-host",
  name: "github",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "1",
  needs: [],
  configSchema: true,
});

const repositorySchema = z.object({ default_branch: z.string() });
const blobSchema = z.object({ content: z.string(), encoding: z.literal("base64") });

type RepositoryAccess = Pick<CodeHost, "gitAccess" | "bot">;
type HostOptions = Readonly<{ now: () => number; sleep?: (ms: number) => Promise<void> }>;

export function createGitHubCodeHost(
  options: { client?: GitHubClient; sleep?: (ms: number) => Promise<void> } = {},
): CodeHostPlugin {
  const client = options.client ?? createFetchGitHubClient();
  return {
    definition,
    label: "GitHub",
    connect: async () => null,
    disconnect: (context, connection) => context.connections.remove(connection.id),
    host(context, connection) {
      const now = () => context.now();
      const account = gitHubAccount(context, connection, client);
      const access = createGitHubRepositoryAccess({
        now,
        account: (repository, mode) => ({
          signIn: async (purpose) =>
            (await account.provider(repository, mode === "read" ? mode : undefined)).signIn(
              purpose,
            ),
          botIdentity: () => account.bot(repository),
        }),
      });
      return gitHubHost(account, access, { now, ...options });
    },
  };
}

/* Why: Until Paws connects its GitHub App through the plugin, the sign-in comes from the app that
 * Paws already has.
 */
export function boundGitHubHost(binding: GitHubBinding, access: RepositoryAccess): CodeHost {
  return gitHubHost(boundGitHubAccount(binding), access, { now: () => Date.now() });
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
        const listed = await listAppRepositories({
          ...(await account.app()),
          now: new Date(now()),
          ...call,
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
