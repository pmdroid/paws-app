import { journalCaught } from "../journal";
import type { EnvSource, PawsPaths } from "../config";
import type { ConnectionChangedEvent, IssueClosedEvent } from "../core";
import { openSecret, sealSecret } from "../credentials";
import {
  commitDashboardStartSteps,
  issueProviderEventSteps,
  issueProviderEventKey,
  sourceIssueHistorySteps,
  issueSourceInstallSteps,
  issueSourceInstallsSteps,
  linearTrackerWorkspaceSteps,
  linearQuestionMirrorSteps,
  releaseClosedIssueBlockerSteps,
  setSyncCursor,
  connectedIssueSourceSteps,
  pluginInUseSteps,
  sourceIssueOfItemSteps,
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
  sessionCreatedKey,
  type LinearSessionTarget,
  type StartedLinearSession,
  createLinearSource,
  createLinearWebhookRoute,
  isLinearSource,
  isLinearSourceInstance,
  type LinearActivityDetail,
  type LinearClientRead,
  type AcceptedLinearEvent,
} from "../linear";
import { dashboardUrl } from "../dashboard-links";
import type {
  IssueProviderInstance,
  IssueSource,
  IssueSourceSignIn,
  RepositoryTracker,
} from "../plugins";
import { createSessionMirror, type SessionMirrorActs } from "../session-mirror";
import { linearWebhookSecret } from "../settings";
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
  repositoryTracker?: RepositoryTracker | undefined;
  installedIssueSources?: readonly IssueSource[];
  githubSignIn?: boolean;
  /* Why: This Paws has no installed Linear plugin, or it couldn't start. */
  linearMissing?: boolean;
  linearPlugin?: boolean;
  linearSignIn?: IssueSourceSignIn;
  linearReconnectUrl?: string | null;
  linearWebhooks: boolean;
  linearClient: LinearClientRead;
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
  const issueSourcePlugins = options.issueSources ?? [];
  const sessionMirror = createSessionMirror({
    db: store,
    providers,
    works: options.runsJobs,
    acts: options.acts,
    now,
  });
  const installSecrets: IssueSourceSecrets = options.secrets ?? {
    seal: (name, value) => sealSecret(paths.secretsDir, name, value),
    open: (name, text) => openSecret(paths.secretsDir, name, text),
  };
  const linearSource =
    !options.linearMissing && (options.githubSignIn || options.linearPlugin)
      ? createLinearSource({
          env,
          fetch: options.linearFetch,
          ...(options.linearSignIn ? { signIn: options.linearSignIn } : {}),
          handledStart: async (instance, issueId, eventId) => {
            const event = await store.run((q) =>
              issueProviderEventSteps(q, issueProviderEventKey(instance, eventId)),
            );
            return event?.externalId === issueId && event.outcome === "handled";
          },
          issueHistory: (instance, issueId) =>
            store.run((q) => sourceIssueHistorySteps(q, instance, issueId)),
          sharedClient: async () => {
            const { clientId, clientSecret } = await options.linearClient();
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
  const installedIssueSources = options.installedIssueSources ?? [];
  const installedNames = new Set(installedIssueSources.map(({ definition }) => definition.name));
  const allIssueSources = [
    ...issueSourcePlugins.filter(({ definition }) => !installedNames.has(definition.name)),
    ...installedIssueSources,
    ...(linearSource ? [linearSource] : []),
  ];
  const runningTrackers = new Set(
    [
      ...providers.map(({ definition }) => definition),
      ...allIssueSources.map(({ definition }) => definition),
      ...(options.repositoryTracker ? [options.repositoryTracker.definition] : []),
    ].map(({ name }) => name),
  );
  const blockerHolds = createBlockerHolds({
    store,
    provider: (instance) => issueIntake.provider(instance),
    instances: () => issueIntake.instances(),
    releases: options.releases,
    deployed: options.deployed,
    now,
  });
  const issueIntake: IssueIntake = createIssueIntake({
    db: store,
    providers,
    authorize: authorizeWorkspaceMemberByEmail(store),
    sessionEvents: (mirrored, events) => sessionMirror.receive(mirrored, events),
    async awaitsSource(instance) {
      const source = await store.run((q) => connectedIssueSourceSteps(q, instance));
      if (source === null) return false;
      // Why: While GitHub Issues runs, a repository without an instance is switched off or couldn't be read.
      return source !== "github-issues" || !runningTrackers.has(source);
    },
    handlers: {
      start: (request) => startWorkFromIssue(store, request),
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
  });
  const issueSources = createIssueSources({
    db: store,
    sources: allIssueSources,
    intake: issueIntake,
    mirror: sessionMirror,
    secrets: installSecrets,
    publicUrl: options.publicUrl,
    ...(options.linearReconnectUrl
      ? { signIn: { source: "linear", reconnectUrl: options.linearReconnectUrl } }
      : {}),
    now,
  });
  const linearInstanceFor = async (workspaceId: string | null): Promise<string | null> => {
    if (workspaceId === null || !linearSource) return null;
    const install = linearSource.install(workspaceId);
    if (install === null || !(await install.connection()).connected) return null;
    return install.instance;
  };
  async function linearSessionStarterFor(
    workspaceId: string,
    builtin?: SessionStarter,
  ): Promise<SessionStarter | undefined> {
    if (!linearSource) return builtin;
    const install = linearSource.install(workspaceId);
    if (!install || !(await issueIntake.provider(install.instance)?.connection())?.connected)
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
        active.account?.id !== organizationId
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
  const linearPath =
    options.linearWebhooks && !options.linearMissing
      ? {
          route: createLinearWebhookRoute({
            ...(options.linearMembersChanged
              ? { membersChanged: options.linearMembersChanged }
              : {}),
            webhookSecrets: async () => [
              await linearWebhookSecret(store, paths.home, env),
              ...((await linearSource?.webhookSecrets()) ?? []),
            ],
            workspaceFor: async (organizationId) =>
              organizationId === null
                ? null
                : ((
                    await store.run((q) =>
                      options.githubSignIn
                        ? linearTrackerWorkspaceSteps(q, organizationId)
                        : workspaceForOrganizationSteps(q, organizationId),
                    )
                  )?.id ?? null),
            plugin: async (request, workspaceId) => {
              const linearInstance = await linearInstanceFor(workspaceId);
              if (linearInstance === null) return null;
              return issueIntake.handleWebhook(linearInstance, request);
            },
            setCursor: (name, cursorMs) => setSyncCursor(store, name, cursorMs),
          }),
        }
      : undefined;
  const intakeWebhooks = {
    handleWebhook: (target: string, request: Request) =>
      linearSource && isLinearSourceInstance(target)
        ? options.githubSignIn && linearPath
          ? linearPath.route(request)
          : Promise.resolve(new Response("not found", { status: 404 }))
        : issueIntake.handleWebhook(target, request),
  };
  const deliverIssueUpdate = issueUpdateDeliverer({
    provider: (instance) => issueIntake.provider(instance),
    awaitsPlugin: (itemId) =>
      store.run(function* (q) {
        const issue = yield* sourceIssueOfItemSteps(q, itemId);
        return (
          issue !== null &&
          !runningTrackers.has(issue.provider) &&
          (yield* pluginInUseSteps(q, "issue-provider", issue.provider))
        );
      }),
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
    sourceProjectOverview: projectOverviewReader((instance) => issueIntake.provider(instance)),
    sourceRepositoryHints: repositoryHintsReader((instance) => issueIntake.provider(instance)),
    sourceRepositorySuggestions: repositorySuggestionReader((instance) =>
      issueIntake.provider(instance),
    ),
    linearSource: allIssueSources.find(isLinearSource) ?? null,
  };
}
