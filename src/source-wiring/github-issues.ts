import { createHash } from "node:crypto";
import { githubConnectionSteps, githubIssueMemberSteps, type Db } from "../db";
import type { IssueIntake } from "../issue-intake";
import type { RepositoryTracker, RepositoryTrackerOptions } from "../plugins";
import type { GitHubIssueApp, GitHubIssueCalls } from "../plugins";

type RepositoryInstall = Pick<
  RepositoryTrackerOptions,
  "repository" | "repositoryId" | "values"
> & {
  workspaceId: string;
  generation: number;
  app: GitHubIssueApp;
  github: GitHubIssueCalls;
  webhookSecret: string;
  verifyInstallation?: () => Promise<boolean>;
  since?: number;
  access: RepositoryTrackerOptions["binding"];
};

const ISSUE = String.raw`\/issues\/[1-9]\d*`;
const ALLOWED = {
  GET: RegExp(
    String.raw`^(${ISSUE}(\/comments\?[\w=&]+)?|\/issues\?[\w=&:.-]+|\/collaborators\/[\w-]+\/permission)?$`,
  ),
  POST: RegExp(String.raw`^\/issues$|^${ISSUE}\/(labels|comments)$`),
  PATCH: RegExp(`^${ISSUE}$`),
  DELETE: RegExp(String.raw`^${ISSUE}\/labels\/[^/?#]+$`),
};

/* Security: A tracker names its own paths. Only the issue calls it needs in the connected repository and the account behind an actor's ID are allowed, in the form that reaches GitHub. */
function allowedPath(repository: string, method: string, path: string) {
  const base = "https://api.github.com";
  const url = URL.parse(base + path);
  if (url?.origin !== base || url.pathname + url.search !== path) return false;
  if (method === "GET" && /^\/user\/[1-9]\d*$/.test(path)) return true;
  const root = "/repos/" + repository;
  return (
    path.startsWith(root) &&
    Object.hasOwn(ALLOWED, method) &&
    ALLOWED[method as keyof typeof ALLOWED].test(path.slice(root.length))
  );
}

export function registerGitHubIssues(
  store: Db,
  intake: IssueIntake,
  tracker: RepositoryTracker,
  install: RepositoryInstall,
) {
  const { workspaceId, repository, repositoryId, app, github, webhookSecret } = install;
  const instance =
    "github-issues-" +
    createHash("sha256")
      .update(
        JSON.stringify([
          workspaceId,
          app.appId,
          app.installationId,
          repositoryId,
          install.generation,
          install.since,
        ]),
      )
      .digest("hex")
      .slice(0, 32);
  async function binding() {
    const connection = await store.run((q) => githubConnectionSteps(q, workspaceId));
    if (
      connection?.installation_id !== app.installationId ||
      connection.generation !== install.generation ||
      !connection.secret_id
    )
      return null;
    const names: unknown = JSON.parse(connection.repositories);
    if (
      !Array.isArray(names) ||
      !names.some(
        (name) => typeof name === "string" && name.toLowerCase() === repository.toLowerCase(),
      )
    )
      return null;
    return install.access();
  }
  const { provider } = tracker.create({
    instance,
    repository,
    repositoryId,
    values: install.values,
    since: install.since,
    appId: Number(app.appId),
    installationId: Number(app.installationId),
    binding,
    // Security: An unrelated App's webhook secret cannot authenticate this installation.
    verify: (body, signature) => github.signed(body, signature, webhookSecret),
    async request({ method, path, body, signal }) {
      if (!allowedPath(repository, method, path))
        throw new Error("Paws refused a GitHub request outside " + repository);
      if (!(await binding())) throw new Error("GitHub Issues binding unavailable");
      return github.request(app, repository, { method, path, body, signal });
    },
  });
  // Invariant: Work is stored under this ID and name, so a package can't choose its own.
  const entry = { instance, definition: tracker.definition, provider };
  intake.register(entry, {
    repository,
    install: { workspaceId, label: tracker.label },
    async active() {
      const current = await binding();
      return (
        !!current?.enabled &&
        current.issuesWrite &&
        current.issuesEvents &&
        (!install.verifyInstallation || (await install.verifyInstallation()))
      );
    },
    async authorize(actor) {
      const current = await binding();
      if (!current?.enabled || !current.issuesWrite || !current.issuesEvents) return null;
      return store.run((q) => githubIssueMemberSteps(q, workspaceId, repository, Number(actor.id)));
    },
  });
  return entry;
}
