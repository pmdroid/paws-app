import { journalCaught } from "../journal";
import type { EnvSource, PawsPaths } from "../config";
import type { ConnectionChangedEvent, IssueClosedEvent } from "../core";
import { openSecret, sealSecret } from "../credentials";
import {
  claimLinearDeliverySteps,
  commitDashboardStartSteps,
  copyLinearStateToPluginSteps,
  issueProviderEventSteps,
  issueProviderEventKey,
  sourceIssueHistorySteps,
  issueSourceInstallSteps,
  issueSourceInstallsSteps,
  linearTrackerWorkspaceSteps,
  linearQuestionMirrorSteps,
  linearPathDefaultSteps,
  linearWorkspaceIdsSteps,
  setLinearPathDefaultSteps,
  releaseClosedIssueBlockerSteps,
  effectiveLinearPluginPathSteps,
  recordLinearWatchSteps,
  setSyncCursor,
  workspaceForOrganizationSteps,
  type Db,
  type Q,
} from "../db";
import {
  authorizeWorkspaceMemberByEmail,
  createIssueIntake,
  type IssueIntake,
  type IssueIntakeHandlers,
} from "../issue-intake";
import { createIssueSources, type IssueSourceSecrets } from "../issue-sources";
import type { RunnerReleases, RunningDeploy } from "../intake";
import {
  createLinearAuth,
  sessionCreatedKey,
  type LinearSessionTarget,
  type StartedLinearSession,
  createLinearPathRouter,
  recordEndedLinearSends,
  createLinearSource,
  gateLinearSource,
  isLinearSource,
  isLinearSourceInstance,
  readStoredToken,
  type LinearActivityDetail,
  type LinearAuth,
  type AcceptedLinearEvent,
} from "../linear";
import { dashboardUrl } from "../dashboard-links";
import type { IssueProviderInstance, IssueSource } from "../plugins";
import { createSessionMirror, type SessionMirrorActs } from "../session-mirror";
import { linearWebhookSecret } from "../settings";
import { adoptLinearCredential, type LinearAdoption } from "./adopt-linear";
import { createBlockerHolds } from "./blocker-holds";
import { issueUpdateDeliverer } from "./issue-updates";
import { projectOverviewReader } from "./project-overview";
import { repositoryHintsReader, repositorySuggestionReader } from "./repository-suggestions";
import { refreshWorkFromIssue, startWorkFromIssue } from "../work-start";

type SessionStarter = (
  target: LinearSessionTarget,
  url: string,
  signal?: AbortSignal,
) => Promise<StartedLinearSession>;

export type SourceWiringOptions = {
  store: Db;
  paths: Pick<PawsPaths, "home" | "secretsDir">;
  env: EnvSource;
  publicUrl: string | null;
  runsJobs: boolean;
  acts: SessionMirrorActs;
  closeIssue: (closed: IssueClosedEvent) => Promise<void>;
  connectionChanged: (changed: ConnectionChangedEvent) => Promise<void>;
  linearMembersChanged?: (event: AcceptedLinearEvent) => Promise<unknown>;
  issueProviders?: readonly IssueProviderInstance[];
  issueSources?: readonly IssueSource[];
  installedIssueSources?: readonly IssueSource[];
  githubSignIn?: boolean;
  linearPlugin?: boolean;
  linearWebhooks: boolean;
  linearClient: Parameters<typeof createLinearAuth>[0]["client"];
  linearFetch?: typeof fetch;
  activityDetail: LinearActivityDetail;
  releases?: RunnerReleases;
  deployed?: RunningDeploy;
  handlers?: Partial<IssueIntakeHandlers>;
  secrets?: IssueSourceSecrets;
  now?: () => number;
  owner?: string;
};

export async function createSourceWiring(options: SourceWiringOptions) {
  const { store, paths, env } = options;
  const providers = options.issueProviders ?? [];
  const { now, owner } = options;
  const issueSourcePlugins =
    options.issueSources ?? (await import("../plugins")).builtinIssueSources();
  const sessionMirror = createSessionMirror({
    db: store,
    providers,
    works: options.runsJobs,
    acts: options.acts,
    now,
  });
  const onLinearPluginPath = async (workspaceId: string) =>
    (await store.run((q) => effectiveLinearPluginPathSteps(q, workspaceId))).mode === "plugin";
  const installSecrets: IssueSourceSecrets = options.secrets ?? {
    seal: (name, value) => sealSecret(paths.secretsDir, name, value),
    open: (name, text) => openSecret(paths.secretsDir, name, text),
  };
  let sharedLinearAuth: Promise<LinearAuth> | null = null;
  const oldLinearAuth = () =>
    (sharedLinearAuth ??= createLinearAuth({
      db: store,
      secretsDir: paths.secretsDir,
      clientId: null,
      clientSecret: null,
      client: options.linearClient,
      fetch: options.linearFetch,
      now,
    }));
  const linearAuthFacade: LinearAuth = {
    hasToken: async () => (await readStoredToken(store, paths.secretsDir)) !== null,
    ensureFresh: async () => (await oldLinearAuth()).ensureFresh(),
    forceRefresh: async () => (await oldLinearAuth()).forceRefresh(),
  };
  const linearSource =
    options.githubSignIn || options.linearPlugin
      ? createLinearSource({
          env,
          fetch: options.linearFetch,
          handledStart: async (instance, issueId, eventId) => {
            const event = await store.run((q) =>
              issueProviderEventSteps(q, issueProviderEventKey(instance, eventId)),
            );
            return event?.externalId === issueId && event.outcome === "handled";
          },
          issueHistory: (instance, issueId) =>
            store.run((q) => sourceIssueHistorySteps(q, instance, issueId)),
          sharedAuth: () => (options.githubSignIn ? null : linearAuthFacade),
          sharedClient: async () => {
            const client = options.linearClient;
            const { clientId, clientSecret } = await (typeof client === "function"
              ? client()
              : { clientId: null, clientSecret: null });
            return { clientId, clientSecret };
          },
          sharedWebhookSecret: () => linearWebhookSecret(store, paths.home, env),
          webhookConfigs: (workspaceId) =>
            store.run(function* (q) {
              const installs = yield* issueSourceInstallsSteps(q, workspaceId ?? null, "linear");
              return new Map(
                installs
                  .filter((row) => row.state === "connected" && row.revokedAt === null)
                  .map((row) => [row.id, row.config]),
              );
            }),
          mirror: {
            mirrorQuestions: () => store.run(linearQuestionMirrorSteps),
            activityDetail: (kind, key) =>
              options.activityDetail(kind, key.replace(/^(outbox|post):/, "")),
            sessionUrl: (sessionId, itemId) =>
              options.publicUrl === null
                ? null
                : dashboardUrl(
                    new URL(options.publicUrl).origin,
                    `/issues/${encodeURIComponent(itemId ?? sessionId)}`,
                  ),
          },
        })
      : null;
  let linearAdoption: LinearAdoption | null = null;
  if (!options.githubSignIn && linearSource && (await linearAuthFacade.hasToken())) {
    await adoptNewLinearWorkspaces();
    linearAdoption = await adoptLinearCredential({
      db: store,
      secretsDir: paths.secretsDir,
      secrets: installSecrets,
      env,
      client: options.linearClient,
      fetch: options.linearFetch,
      now: now ?? Date.now,
      old: await oldLinearAuth(),
    });
  }

  async function adoptNewLinearWorkspaces() {
    await store.transaction(function* (q) {
      const at = (now ?? Date.now)();
      // Why: An installation that never chose a default moves to the plugin once. Migration 0172 already copied its state, which is old by now, so it is copied again.
      const moves = (yield* linearPathDefaultSteps(q)).changedAt === null;
      for (const id of yield* linearWorkspaceIdsSteps(q)) {
        const path = yield* effectiveLinearPluginPathSteps(q, id);
        if (path.mode !== "plugin") continue;
        const installed = (yield* issueSourceInstallSteps(q, id, "linear")) !== null;
        if (installed && !(moves && path.override === null)) continue;
        yield* copyLinearStateToPluginSteps(q, id, at);
      }
      if (moves) yield* setLinearPathDefaultSteps(q, { mode: "plugin", changedBy: null, now: at });
    });
  }
  const installedIssueSources = options.installedIssueSources ?? [];
  const installedNames = new Set(installedIssueSources.map(({ definition }) => definition.name));
  const allIssueSources = [
    ...issueSourcePlugins.filter(({ definition }) => !installedNames.has(definition.name)),
    ...installedIssueSources,
    ...(linearSource ? [gateLinearSource(linearSource, onLinearPluginPath)] : []),
  ];
  const blockerHolds = createBlockerHolds({
    store,
    provider: (instance) => issueIntake?.provider(instance),
    instances: () => issueIntake?.instances() ?? [],
    releases: options.releases,
    deployed: options.deployed,
    now,
  });
  const issueIntake: IssueIntake | null =
    providers.length > 0 || allIssueSources.length > 0
      ? createIssueIntake({
          db: store,
          providers,
          authorize: authorizeWorkspaceMemberByEmail(store),
          sessionEvents: (mirrored, events) => sessionMirror.receive(mirrored, events),
          handlers: {
            start: async (request) => {
              if (
                isLinearSourceInstance(request.instance) &&
                (await store.transaction((q) =>
                  claimLinearDeliverySteps(q, {
                    dedupeKey: request.eventKey,
                    sessionId: null,
                    sessionStartKey: request.eventKey,
                    workspaceId: request.owner.workspaceId,
                    path: "plugin",
                    now: (now ?? Date.now)(),
                  }),
                )) !== "plugin"
              )
                return {
                  kind: "refused" as const,
                  reason: "The built-in Linear path already took this start.",
                };
              return startWorkFromIssue(store, request);
            },
            changed: (changed) => refreshWorkFromIssue(store, changed),
            closed: async ({ instance, issue, install, outcome, closedAtMs }) => {
              await options.closeIssue({
                kind: "issue_closed",
                issue: {
                  source: issue.provider,
                  sourceName: install?.label ?? issue.provider,
                  externalId: issue.externalId,
                  key: issue.key,
                  organizationId: null,
                  ...(install ? { workspaceId: install.workspaceId } : {}),
                },
                outcome,
                closedAtMs,
              });
              if (outcome === "withdrawn") return;
              const blocker = { kind: issue.provider, ref: issue.externalId };
              const completed = outcome === "completed";
              if (completed) await blockerHolds.blockerClosed(blocker, instance);
              await store.transaction((q) =>
                releaseClosedIssueBlockerSteps(q, blocker, install?.workspaceId ?? null, completed),
              );
            },
            connectionChanged: ({ source, change }) =>
              options.connectionChanged({
                kind: "connection_changed",
                source,
                change: change.change,
              }),
            ...options.handlers,
          },
          now,
          owner,
        })
      : null;
  const issueSources =
    issueIntake && allIssueSources.length > 0
      ? createIssueSources({
          db: store,
          sources: allIssueSources,
          intake: issueIntake,
          mirror: sessionMirror,
          secrets: installSecrets,
          publicUrl: options.publicUrl,
          now,
        })
      : null;
  const linearInstanceFor = async (workspaceId: string | null): Promise<string | null> => {
    if (workspaceId === null || !linearSource || !issueSources) return null;
    const install = linearSource.install(workspaceId);
    if (install === null || !(await install.connection()).connected) return null;
    return install.instance;
  };
  async function linearSessionStarterFor(
    workspaceId: string,
    builtin?: SessionStarter,
  ): Promise<SessionStarter | undefined> {
    if (!linearSource || !(await onLinearPluginPath(workspaceId))) return builtin;
    const install = linearSource.install(workspaceId);
    if (
      !install ||
      !issueIntake ||
      !(await issueIntake.provider(install.instance)?.connection())?.connected
    )
      return undefined;
    const initial = await store.run((q) => issueSourceInstallSteps(q, workspaceId, "linear"));
    if (!initial?.account || initial.state !== "connected" || initial.revokedAt !== null)
      return undefined;
    const organizationId = initial.account.id;
    const assertCurrent = function* (q: Q, lock: boolean) {
      const active = yield* issueSourceInstallSteps(q, workspaceId, "linear", lock);
      if (
        !active ||
        active.id !== initial.id ||
        active.state !== "connected" ||
        active.revokedAt !== null ||
        active.connectedAt !== initial.connectedAt ||
        active.account?.id !== organizationId ||
        (yield* effectiveLinearPluginPathSteps(q, workspaceId)).mode !== "plugin"
      )
        throw new Error("The Linear installation changed.");
    };
    return async (target, url, signal) => {
      const result = await install.startSession(
        target,
        url,
        signal,
        async (id) => {
          if (id !== organizationId || linearSource.install(workspaceId) !== install)
            throw new Error("The Linear installation changed.");
          await store.run((q) => assertCurrent(q, false));
        },
        async (session) => {
          const eventId = sessionCreatedKey(session.sessionId);
          const at = (now ?? Date.now)();
          return store.transaction(function* (q) {
            yield* assertCurrent(q, true);
            const path = yield* claimLinearDeliverySteps(q, {
              dedupeKey: eventId,
              sessionId: session.sessionId,
              sessionStartKey: eventId,
              workspaceId,
              path: "plugin",
              now: at,
            });
            if (path !== "plugin") return false;
            return yield* commitDashboardStartSteps(
              q,
              {
                instance: install.instance,
                eventId,
                event: "start_requested",
                externalId: session.issueId,
                key: session.key,
                actorId: session.actorId,
                occurredAtMs: session.createdAtMs,
              },
              at,
            );
          });
        },
      );
      void issueIntake
        .drain()
        .catch((error: unknown) =>
          journalCaught(error, "sourceWiring.startLinearSession.drain", null),
        );
      return result;
    };
  }
  const linearPath = options.linearWebhooks
    ? createLinearPathRouter({
        pluginOnly: options.githubSignIn,
        membersChanged: options.linearMembersChanged,
        webhookSecret: () => linearWebhookSecret(store, paths.home, env),
        ...(linearSource && issueIntake
          ? {
              pluginWebhookSecrets: () => linearSource.webhookSecrets(),
              plugin: async (request: Request, workspaceId: string | null) => {
                const linearInstance = await linearInstanceFor(workspaceId);
                if (linearInstance === null)
                  return Response.json({ ok: false, reason: "unavailable" }, { status: 503 });
                return issueIntake.handleWebhook(linearInstance, request);
              },
              pluginReadyFor: async (workspaceId: string | null) =>
                (await linearInstanceFor(workspaceId)) !== null,
            }
          : {}),
        store: {
          modeFor: (organizationId) =>
            store.run(function* (q) {
              const found =
                organizationId === null
                  ? null
                  : options.githubSignIn
                    ? yield* linearTrackerWorkspaceSteps(q, organizationId)
                    : yield* workspaceForOrganizationSteps(q, organizationId);
              if (!found) return { workspaceId: null, mode: "builtin" as const };
              const setting = yield* effectiveLinearPluginPathSteps(q, found.id);
              return { workspaceId: found.id, mode: setting.mode };
            }),
          claim: (input) => store.transaction((q) => claimLinearDeliverySteps(q, input)),
          record: (input) => store.run((q) => recordLinearWatchSteps(q, input)),
          recordSends: (input) => recordEndedLinearSends(store, input),
          setCursor: (name, cursorMs) => setSyncCursor(store, name, cursorMs),
        },
      })
    : undefined;
  const intakeWebhooks = issueIntake && {
    handleWebhook: (target: string, request: Request) =>
      linearSource && isLinearSourceInstance(target)
        ? options.githubSignIn && linearPath
          ? linearPath.route(request, async () => new Response(null, { status: 404 }))
          : Promise.resolve(new Response("not found", { status: 404 }))
        : issueIntake.handleWebhook(target, request),
  };
  const deliverIssueUpdate = issueUpdateDeliverer({
    store,
    provider: (instance) => issueIntake?.provider(instance),
    publicUrl: options.publicUrl,
  });
  return {
    sessionMirror,
    issueIntake,
    blockerHolds,
    intakeWebhooks,
    issueSources,
    linearPath,
    linearSessionStarterFor,
    deliverIssueUpdate,
    sourceProjectOverview: projectOverviewReader((instance) => issueIntake?.provider(instance)),
    sourceRepositoryHints: repositoryHintsReader((instance) => issueIntake?.provider(instance)),
    sourceRepositorySuggestions: repositorySuggestionReader((instance) =>
      issueIntake?.provider(instance),
    ),
    linearSource: allIssueSources.find(isLinearSource) ?? null,
    linearAdoption,
  };
}
