import { z } from "zod";
import {
  envSetting,
  experimentalSettings,
  loadGitHubAppCredentials,
  type EnvSource,
} from "../config";
import {
  githubConnectionSteps,
  listWorkspaceIds,
  readSetting,
  replaceSetting,
  type Db,
} from "../db";
import {
  acquireOperationToken,
  createFetchGitHubClient,
  signAppJwt,
  type GitHubBinding,
} from "../github";
import type { IssueIntake } from "../issue-intake";
import { journalCaught } from "../journal";
import { type GitHubIssuesOptions } from "../plugins";
import { registerGitHubIssues } from "./github-issues";

const name = z
  .string()
  .regex(/^[a-z0-9-]+\/[a-z0-9._-]+$/i)
  .refine((n) => !n.endsWith("/.") && !n.endsWith("/.."));
const id = z.number().int().positive();
const selection = z.object({
  repository: name,
  repositoryId: id,
  appId: z.string(),
  installationId: z.string(),
  generation: z.number().int(),
  since: z.number(),
});
type Selection = z.infer<typeof selection>;
const key = (workspaceId: string) => "github-issues.v1:" + workspaceId;
type Credentials = { app: GitHubBinding; webhookSecret: string; generation: number };
type Resolve = (workspaceId: string, repository: string) => Promise<Credentials | null>;

export function githubIssueCredentials(
  store: Db,
  home: string,
  env: EnvSource,
  resolve: (repository: string) => Promise<{
    appId: string;
    clientId: string;
    installationId: string | null;
    generation: number;
  }>,
): Resolve {
  const client = createFetchGitHubClient();
  return async (workspaceId, repository) => {
    if (!experimentalSettings(home).pluginSystem) return null;
    const connected = await store.run((q) => githubConnectionSteps(q, workspaceId));
    if (
      !connected?.secret_id ||
      !connected.installation_id ||
      !z.array(z.string()).parse(JSON.parse(connected.repositories)).includes(repository)
    )
      return null;
    const current = loadGitHubAppCredentials(home, env);
    if (!current?.webhookSecret || !current.privateKeyPem) return null;
    // Security: Never join one App's environment signing key to another App saved through the dashboard.
    if (
      Boolean(envSetting(env, "github", "appId")) !==
      Boolean(envSetting(env, "github", "webhookSecret"))
    )
      return null;
    const active = await resolve(repository);
    if (
      active.appId !== current.appId ||
      active.clientId !== current.clientId ||
      active.installationId !== connected.installation_id ||
      active.generation !== connected.generation
    )
      return null;
    return {
      app: {
        appId: current.appId,
        privateKeyPem: current.privateKeyPem,
        installationId: connected.installation_id,
        client,
      },
      webhookSecret: current.webhookSecret,
      generation: connected.generation,
    };
  };
}

async function inspect(app: GitHubBinding, repository: string) {
  const [owner = "", repo = ""] = repository.split("/");
  const path = "/repos/" + repository;
  const signal = AbortSignal.timeout(12000);
  const result = await app.client.request({
    method: "GET",
    path: path + "/installation",
    token: signAppJwt(app.appId, app.privateKeyPem),
    signal,
  });
  const installation = z
    .object({
      id,
      app_id: id,
      suspended_at: z.null(),
      permissions: z.object({ issues: z.literal("write") }),
      events: z.array(z.string()),
    })
    .safeParse(result.body);
  if (
    result.status !== 200 ||
    !installation.success ||
    String(installation.data.id) !== app.installationId ||
    String(installation.data.app_id) !== app.appId ||
    !installation.data.events.includes("issues")
  )
    return null;
  const token = await acquireOperationToken({ ...app, owner, repo }, "pr");
  const found = await app.client.request({ method: "GET", path, token, signal });
  const match = z
    .object({ id, full_name: z.string(), has_issues: z.literal(true) })
    .safeParse(found.body);
  return found.status === 200 &&
    match.success &&
    match.data.full_name.toLowerCase() === repository.toLowerCase()
    ? match.data.id
    : null;
}
function parse(raw: string | null) {
  return raw ? z.array(selection).parse(JSON.parse(raw)) : [];
}
function matches(current: Credentials | null, saved: Selection) {
  return (
    current?.app.appId === saved.appId &&
    current.app.installationId === saved.installationId &&
    current.generation === saved.generation
  );
}

export function createGitHubIssueRoutes(store: Db, intake: IssueIntake, resolve: Resolve) {
  const routes = new Map<string, string | null>();
  async function list(workspaceId: string) {
    return parse(await readSetting(store, key(workspaceId)));
  }
  async function toggle(workspaceId: string, repository: string, enabled: boolean) {
    if (!name.safeParse(repository).success) return false;
    const before = await readSetting(store, key(workspaceId));
    const next = parse(before).filter((r) => r.repository !== repository);
    if (enabled) {
      const current = await resolve(workspaceId, repository);
      if (!current) return false;
      const { app, generation } = current;
      const repositoryId = await inspect(app, repository);
      if (!repositoryId) return false;
      next.push({
        repository,
        repositoryId,
        generation,
        installationId: app.installationId,
        appId: app.appId,
        since: Date.now(),
      });
    }
    return replaceSetting(store, key(workspaceId), before, JSON.stringify(next));
  }
  async function register(
    workspaceId: string,
    saved: Selection,
    labels: GitHubIssuesOptions["labels"],
  ) {
    const { repository, repositoryId } = saved;
    const original = await resolve(workspaceId, repository);
    if (!original || !matches(original, saved)) return;
    const access = async () => {
      if (
        !(await list(workspaceId)).some(
          (r) => r.repository === repository && r.since === saved.since,
        )
      )
        return null;
      const current = await resolve(workspaceId, repository);
      if (!current || !matches(current, saved) || current.webhookSecret !== original.webhookSecret)
        return null;
      return { enabled: true, issuesWrite: true, issuesEvents: true };
    };
    const routeKey = saved.installationId + ":" + repositoryId;
    if (routes.has(routeKey)) {
      const previous = routes.get(routeKey);
      if (previous) intake.unregister(previous);
      routes.set(routeKey, null);
      return;
    }
    const entry = registerGitHubIssues(store, intake, {
      ...original,
      workspaceId,
      repository,
      repositoryId,
      labels,
      access,
      verifyInstallation: async () => (await inspect(original.app, repository)) === repositoryId,
      since: saved.since,
    });
    routes.set(routeKey, entry.instance);
  }
  return {
    async enabled(workspaceId: string) {
      return (await list(workspaceId)).map((row) => row.repository);
    },
    toggle,
    async start(readLabels: (workspaceId: string) => Promise<unknown>) {
      for (const workspaceId of await listWorkspaceIds(store)) {
        const selected = await list(workspaceId).catch((error: unknown) => {
          journalCaught(error, "githubIssues.list", null);
          return [];
        });
        for (const saved of selected) {
          try {
            const labels = z
              .strictObject({
                startLabel: z.string(),
                startedLabel: z.string(),
                reviewLabel: z.string(),
              })
              .partial()
              .optional()
              .parse(await readLabels(workspaceId));
            await register(workspaceId, saved, labels);
          } catch (error) {
            journalCaught(error, "githubIssues.register", null);
          }
        }
      }
    },
    async receive(body: unknown, request: Request) {
      const event = z
        .object({ installation: z.object({ id }), repository: z.object({ id }) })
        .safeParse(body);
      if (!event.success) return null;
      const route = routes.get(event.data.installation.id + ":" + event.data.repository.id);
      if (route === null) return new Response("Ambiguous GitHub installation", { status: 403 });
      if (!route) return null;
      return intake.handleWebhook(route, request);
    },
  };
}
