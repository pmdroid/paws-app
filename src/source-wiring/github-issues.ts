import { createHash } from "node:crypto";
import { githubConnectionSteps, githubIssueMemberSteps, type Db } from "../db";
import { acquireOperationToken, checkGitHubSignature, type GitHubBinding } from "../github";
import type { IssueIntake } from "../issue-intake";
import { createGitHubIssuesProvider, type GitHubIssuesOptions } from "../plugins";

type RepositoryInstall = Pick<GitHubIssuesOptions, "repository" | "repositoryId" | "labels"> & {
  workspaceId: string;
  generation: number;
  app: GitHubBinding;
  webhookSecret: string;
  verifyInstallation?: () => Promise<boolean>;
  since?: number;
  access: GitHubIssuesOptions["binding"];
};

export function registerGitHubIssues(store: Db, intake: IssueIntake, install: RepositoryInstall) {
  const { workspaceId, repository, repositoryId, app, webhookSecret } = install;
  if (app.tokenProvider && app.tokenProvider.mode !== "app")
    throw new Error("GitHub Issues requires an App installation");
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
  const [owner = "", repo = ""] = repository.split("/");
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
  const entry = createGitHubIssuesProvider({
    instance,
    repository,
    repositoryId,
    labels: install.labels,
    since: install.since,
    appId: Number(app.appId),
    installationId: Number(app.installationId),
    binding,
    // Security: An unrelated App's webhook secret cannot authenticate this installation.
    verify: (body, signature) =>
      checkGitHubSignature({ signature, secret: webhookSecret, body }).ok,
    async request(input) {
      const token = await acquireOperationToken({ ...app, owner, repo }, "pr");
      return app.client.request({ ...input, token });
    },
  });
  intake.register(entry, {
    repository,
    install: { workspaceId, label: "GitHub Issues" },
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
