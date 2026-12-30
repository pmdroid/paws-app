import { z } from "zod";
import { loadGitHubAppCredentials } from "../config";
import {
  githubConnectionSteps,
  listWorkspaceIds,
  lockSettingSectionsSteps,
  movePluginRepositoryValuesSteps,
  readSettingSteps,
  updateSettingSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";
import type { IssueIntake } from "../issue-intake";
import { journalCaught } from "../journal";
import { pluginIdOf, readScopedPluginSettingsSteps, type PluginValues } from "../plugin-settings";
import { PluginConfigError, type RepositoryTracker } from "../plugins";
import type { GitHubIssueApp, GitHubIssueCalls } from "../plugins";
import type { RepositoryRows } from "../settings";
import { registerGitHubIssues } from "./github-issues";

const REPOSITORY = /^[a-z0-9-]+\/(?!\.{1,2}$)[a-z0-9._-]+$/i;
const id = z.number().int().positive();
/* Security: What Paws checked on GitHub when an admin turned a repository on. The switch itself is the plugin's setting, and it counts for nothing without this record. */
const checkedRepository = z.object({
  repository: z.string().regex(REPOSITORY),
  repositoryId: id,
  appId: z.string(),
  installationId: z.string(),
  generation: z.number().int(),
  since: z.number(),
});
type Checked = z.infer<typeof checkedRepository>;
const key = (workspaceId: string) => "github-issues.v2:" + workspaceId;

function* checkedSteps(q: Q, workspaceId: string): Steps<Checked[]> {
  const raw = yield* readSettingSteps(q, key(workspaceId));
  if (raw === null) return [];
  try {
    return z.array(checkedRepository).parse(JSON.parse(raw));
  } catch (error) {
    // Security: Without a readable record every repository has to be checked again.
    journalCaught(error, "githubIssues.checked", null);
    return [];
  }
}

function* changeCheckedSteps(
  q: Q,
  workspaceId: string,
  change: (rows: readonly Checked[]) => readonly Checked[],
): Steps<void> {
  yield* lockSettingSectionsSteps(q);
  const before = yield* checkedSteps(q, workspaceId);
  const next = change(before);
  if (JSON.stringify(next) !== JSON.stringify(before))
    yield* updateSettingSteps(q, key(workspaceId), () => JSON.stringify(next));
}

const forgetSteps = (workspaceId: string, repository: string) => (q: Q) =>
  changeCheckedSteps(q, workspaceId, (rows) => rows.filter((row) => row.repository !== repository));

type Credentials = { app: GitHubIssueApp; webhookSecret: string; generation: number };
type Resolve = (workspaceId: string, repository: string) => Promise<Credentials | null>;

export function githubIssueCredentials(
  store: Db,
  home: string,
  resolve: (repository: string) => Promise<{
    appId: string;
    clientId: string;
    installationId: string | null;
    generation: number;
  }>,
): Resolve {
  return async (workspaceId, repository) => {
    const connected = await store.run((q) => githubConnectionSteps(q, workspaceId));
    if (
      !connected?.secret_id ||
      !connected.installation_id ||
      !z.array(z.string()).parse(JSON.parse(connected.repositories)).includes(repository)
    )
      return null;
    const current = loadGitHubAppCredentials(home);
    if (!current?.webhookSecret || !current.privateKeyPem) return null;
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
      },
      webhookSecret: current.webhookSecret,
      generation: connected.generation,
    };
  };
}

const NOT_CONNECTED =
  "Paws can't use this repository's connection to GitHub. Choose the repository again on the GitHub plugin's page and check the App's webhook secret.";

const installationSchema = z.object({
  id,
  app_id: id,
  suspended_at: z.string().nullable(),
  permissions: z.object({ issues: z.string().optional() }),
  events: z.array(z.string()),
});

/* Invariant: Answers the repository's number, or why Paws can't take issues there. */
async function inspect(
  github: GitHubIssueCalls,
  app: GitHubIssueApp,
  repository: string,
): Promise<{ repositoryId: number } | { problem: string }> {
  const signal = AbortSignal.timeout(12000);
  const result = await github.installation(app, repository, signal);
  const parsed = installationSchema.safeParse(result.body);
  if (result.status === 404)
    return { problem: "The GitHub App isn't installed on this repository." };
  if (result.status !== 200 || !parsed.success)
    return { problem: "GitHub didn't say what the App may do here. Try again." };
  const installation = parsed.data;
  if (String(installation.id) !== app.installationId || String(installation.app_id) !== app.appId)
    return { problem: NOT_CONNECTED };
  if (installation.suspended_at !== null)
    return { problem: "The GitHub App is suspended on GitHub." };
  if (installation.permissions.issues !== "write")
    return { problem: "The GitHub App needs read and write access to Issues." };
  if (!installation.events.includes("issues"))
    return { problem: "The GitHub App has to be subscribed to Issues events." };
  const path = "/repos/" + repository;
  const found = await github.request(app, repository, { method: "GET", path, signal });
  const match = z
    .object({ id, full_name: z.string(), has_issues: z.boolean() })
    .safeParse(found.body);
  if (found.status !== 200 || !match.success)
    return { problem: "Paws couldn't read this repository on GitHub. Try again." };
  if (match.data.full_name.toLowerCase() !== repository.toLowerCase())
    return {
      problem:
        "This repository has another name on GitHub now. Choose it again on the GitHub plugin's page.",
    };
  if (!match.data.has_issues) return { problem: "Issues are turned off for it on GitHub." };
  return { repositoryId: match.data.id };
}

function matches(current: Credentials | null, saved: Checked): current is Credentials {
  return (
    current?.app.appId === saved.appId &&
    current.app.installationId === saved.installationId &&
    current.generation === saved.generation
  );
}

const connectedNames = z.array(z.string());

/* Why: While the plugin doesn't run, Paws can't check a repository. Turning one off still works, so that an admin can remove the plugin. */
export const stoppedGitHubIssues: RepositoryRows = {
  async list(_workspaceId, repositories) {
    return repositories.map((repository) => ({ repository }));
  },
  async saving({ workspaceId, repository, values }) {
    if (values.takeIssues === true)
      throw new PluginConfigError(
        "This plugin isn't running, so Paws can't check the repository. Start the plugin first.",
      );
    return forgetSteps(workspaceId, repository);
  },
};

export function createGitHubIssueRoutes(
  store: Db,
  intake: IssueIntake,
  resolve: Resolve,
  github: GitHubIssueCalls,
  tracker: RepositoryTracker,
  verifyHostDelivery?: (workspaceId: string) => Promise<boolean>,
) {
  const waiting = "Confirm a signed delivery to the active GitHub webhook before taking issues.";
  const verified = async (workspaceId: string) => {
    if (!verifyHostDelivery) return true;
    try {
      return await verifyHostDelivery(workspaceId);
    } catch (error) {
      journalCaught(error, "githubIssues.delivery", null);
      return false;
    }
  };
  const { definition } = tracker;
  const routes = new Map<string, string | null>();
  /* Why: The page says what waits for a restart. A repository starts with the values from then. */
  const started = new Map<string, { route: string; values: string }>();
  const startOf = (workspaceId: string, { repository, since }: Checked) =>
    [workspaceId, repository, since].join(" ");
  const routeOf = ({ installationId, repositoryId }: Checked) =>
    installationId + ":" + repositoryId;
  const numbers = new Map<string, number>();

  function* valuesSteps(
    q: Q,
    workspaceId: string,
    repositories: readonly string[],
  ): Steps<Map<string, PluginValues>> {
    const target = { definition, workspaceId, scope: "repository" } as const;
    const read = yield* readScopedPluginSettingsSteps(q, target, repositories);
    return new Map(read?.rows.map((row) => [row.id, row.effective]));
  }

  /* Security: The switch and the record of the check, both as they are now. */
  async function selected(workspaceId: string) {
    return store.run(function* (q) {
      const rows = yield* checkedSteps(q, workspaceId);
      const names = rows.map(({ repository }) => repository);
      const values = yield* valuesSteps(q, workspaceId, names);
      return rows.flatMap((saved) => {
        const own = values.get(saved.repository);
        return own?.takeIssues === true ? [{ saved, values: own }] : [];
      });
    });
  }

  function valuesProblem(repository: string, values: PluginValues) {
    try {
      tracker.create({
        instance: "github-issues-check",
        ...{ repository, repositoryId: 1, installationId: 1, appId: 1, values },
        verify: () => false,
        binding: async () => null,
        request: async () => ({ status: 503, body: null }),
      });
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : "The plugin can't use these settings.";
    }
  }

  /* Why: Paws knows a connected repository by its name. When GitHub renamed one and an admin chose it again, its switch and labels go on under the new name. */
  async function followRenames(
    workspaceId: string,
    generation: number,
    connected: readonly string[],
  ) {
    const rows = await store.run((q) => checkedSteps(q, workspaceId));
    if (rows.every(({ repository }) => connected.includes(repository))) return;
    const signal = AbortSignal.timeout(5000);
    const numberOf = async (repository: string) => {
      const known = [workspaceId, generation, repository].join(" ");
      const before = numbers.get(known);
      if (before !== undefined) return before;
      const current = await resolve(workspaceId, repository);
      if (!current) return null;
      const path = "/repos/" + repository;
      const found = await github.request(current.app, repository, { method: "GET", path, signal });
      const parsed = z.object({ id, full_name: z.string() }).safeParse(found.body);
      if (!parsed.success || parsed.data.full_name.toLowerCase() !== repository.toLowerCase())
        return null;
      numbers.set(known, parsed.data.id);
      return parsed.data.id;
    };
    const others = connected.filter((name) => !rows.some(({ repository }) => repository === name));
    await Promise.all(
      others.map(async (name) => {
        try {
          const number = await numberOf(name);
          const old = rows.find(
            (row) => row.repositoryId === number && !connected.includes(row.repository),
          );
          if (old) await rename(workspaceId, old, name);
        } catch (error) {
          journalCaught(error, "githubIssues.followRenames", null);
        }
      }),
    );
  }
  const rename = (workspaceId: string, old: Checked, name: string) =>
    store.transaction(function* (q) {
      const pluginId = pluginIdOf(definition);
      const move = { workspaceId, pluginId, from: old.repository, to: name };
      if (!(yield* movePluginRepositoryValuesSteps(q, move))) return;
      yield* changeCheckedSteps(q, workspaceId, (rows) =>
        rows.map((row) =>
          row.repository === old.repository && row.since === old.since
            ? { ...row, repository: name }
            : row,
        ),
      );
    });

  const rows: RepositoryRows = {
    async list(workspaceId, repositories) {
      const connection = await store.run((q) => githubConnectionSteps(q, workspaceId));
      const connected = connection?.secret_id
        ? connectedNames.parse(JSON.parse(connection.repositories))
        : [];
      if (connection) await followRenames(workspaceId, connection.generation, connected);
      const shown = repositories.filter((name) => connected.includes(name));
      const ready = await verified(workspaceId);
      const { checked, values } = await store.run(function* (q) {
        return {
          checked: yield* checkedSteps(q, workspaceId),
          values: yield* valuesSteps(q, workspaceId, shown),
        };
      });
      return Promise.all(
        shown.map(async (repository) => {
          if (!ready) return { repository, note: waiting };
          const own = values.get(repository);
          if (own?.takeIssues !== true) return { repository };
          const saved = checked.find((row) => row.repository === repository);
          if (!saved || !matches(await resolve(workspaceId, repository), saved))
            return {
              repository,
              note: "The connection to GitHub has changed. Paws takes no issues here until you check it again.",
              checkAgain: true,
            };
          const problem = valuesProblem(repository, own);
          if (problem) return { repository, note: problem };
          const start = started.get(startOf(workspaceId, saved));
          if (!start) return { repository, note: "Starts after a restart." };
          if (routes.get(start.route) === null)
            return {
              repository,
              note: "Another workspace takes issues here too, so neither of them does.",
            };
          return start.values === JSON.stringify(own)
            ? { repository }
            : { repository, note: "The changed labels count after a restart." };
        }),
      );
    },
    async saving({ workspaceId, repository, values }) {
      if (values.takeIssues !== true) return forgetSteps(workspaceId, repository);
      const refuse = (reason: string): never => {
        throw new PluginConfigError(reason);
      };
      const problem = valuesProblem(repository, values);
      if (problem) refuse(problem);
      const current = REPOSITORY.test(repository) ? await resolve(workspaceId, repository) : null;
      if (!current) return refuse(NOT_CONNECTED);
      if (!(await verified(workspaceId))) return refuse(waiting);
      const on = await selected(workspaceId);
      // Invariant: New labels alone don't move the time from which issues count.
      if (on.some(({ saved }) => saved.repository === repository && matches(current, saved)))
        return function* () {};
      const { app, generation } = current;
      const found = await inspect(github, app, repository).catch((error: unknown) => {
        journalCaught(error, "githubIssues.inspect", null);
        return { problem: "GitHub didn't answer. Try again." };
      });
      if ("problem" in found) return refuse(found.problem);
      const checked: Checked = {
        repository,
        repositoryId: found.repositoryId,
        generation,
        installationId: app.installationId,
        appId: app.appId,
        since: Date.now(),
      };
      return (q) =>
        changeCheckedSteps(q, workspaceId, (all) => [
          ...all.filter((row) => row.repository !== repository),
          checked,
        ]);
    },
  };

  async function register(workspaceId: string, saved: Checked, values: PluginValues) {
    const { repository, repositoryId } = saved;
    const original = await resolve(workspaceId, repository);
    if (!matches(original, saved) || !(await verified(workspaceId))) return;
    const access = async () => {
      /* Invariant: Delivery can be disabled or its credentials changed after startup. */
      if (!(await verified(workspaceId))) return null;
      if (
        !(await selected(workspaceId)).some(
          ({ saved: now }) => now.repository === repository && now.since === saved.since,
        )
      )
        return null;
      const current = await resolve(workspaceId, repository);
      if (!matches(current, saved) || current.webhookSecret !== original.webhookSecret) return null;
      return { enabled: true, issuesWrite: true, issuesEvents: true };
    };
    const route = routeOf(saved);
    const start = { route, values: JSON.stringify(values) };
    if (routes.has(route)) {
      const previous = routes.get(route);
      if (previous) intake.unregister(previous);
      routes.set(route, null);
      started.set(startOf(workspaceId, saved), start);
      return;
    }
    const entry = registerGitHubIssues(store, intake, tracker, {
      ...original,
      github,
      workspaceId,
      repository,
      repositoryId,
      values,
      access,
      async verifyInstallation() {
        const found = await inspect(github, original.app, repository);
        return "repositoryId" in found && found.repositoryId === repositoryId;
      },
      since: saved.since,
    });
    routes.set(route, entry.instance);
    started.set(startOf(workspaceId, saved), start);
  }
  return {
    rows,
    async start() {
      for (const workspaceId of await listWorkspaceIds(store)) {
        for (const { saved, values } of await selected(workspaceId)) {
          try {
            await register(workspaceId, saved, values);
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
