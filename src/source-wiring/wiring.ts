import { journal } from "../journal";
import type { EnvSource, PawsPaths } from "../config";
import type { IssueClosedEvent } from "../core";
import { openSecret, sealSecret } from "../credentials";
import {
  issueProviderEventSteps,
  issueProviderEventKey,
  sourceIssueHistorySteps,
  issueSourceInstallsSteps,
  linearTrackerWorkspaceSteps,
  releaseClosedIssueBlockerSteps,
  setSyncCursor,
  connectedIssueSourceSteps,
  pluginInUseSteps,
  sourceIssueOfItemSteps,
  sourceWorkOpenSteps,
  syncCursorSteps,
  type Db,
} from "../db";
import {
  authorizeWorkspaceMemberByEmail,
  createIssueIntake,
  issueWebhookInstance,
  type IssueIntake,
  type IssueIntakeHandlers,
} from "../issue-intake";
import {
  configOf,
  createIssueSources,
  sourceSettingsSteps,
  type IssueSourceSecrets,
} from "../issue-sources";
import type { RunnerReleases, RunningDeploy } from "../intake";
import { createSourceWebhookRoute } from "./webhook";
import { defaultRecorder } from "../metrics";
import type { IssueSourceHost } from "../plugins";
import { dashboardIssuePath, dashboardUrl } from "../dashboard-links";
import type { IssueProviderInstance, IssueSource, RepositoryTracker } from "../plugins";
import {
  createSessionMirror,
  type SessionMirrorActs,
  type SessionMirrorOptions,
} from "../session-mirror";
import { createBlockerHolds } from "./blocker-holds";
import { createIssueStarts } from "./issue-starts";
import { issueUpdateDeliverer } from "./issue-updates";
import { projectOverviewReader } from "./project-overview";
import { repositoryHintsReader, repositorySuggestionReader } from "./repository-suggestions";
import { createNewIssuePlaces } from "../tracker-issues";
import { refreshWorkFromIssue, startWorkFromIssue } from "../work-start";

export type SourceWiringOptions = {
  store: Db;
  paths: Pick<PawsPaths, "home" | "secretsDir">;
  env: EnvSource;
  publicUrl: string | null;
  /* Why: PAWS_WEBHOOK_URL, the public address for webhooks when it differs from the dashboard's. */
  webhookUrl?: string | null;
  local?: Parameters<typeof createIssueSources>[0]["local"];
  runsJobs: boolean;
  acts: SessionMirrorActs;
  statuses?: SessionMirrorOptions["statuses"];
  closeIssue: (closed: IssueClosedEvent) => Promise<void>;
  issueProviders?: readonly IssueProviderInstance[];
  issueSources?: readonly IssueSource[];
  repositoryTracker?: RepositoryTracker | undefined;
  installedIssueSources?: readonly IssueSource[];
  sourceFetch?: typeof fetch;
  linearWebhooks: boolean;
  activityDetail: NonNullable<IssueSourceHost["activityDetail"]>;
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
    statuses: options.statuses,
    now,
  });
  const installSecrets: IssueSourceSecrets = options.secrets ?? {
    seal: (name, value) => sealSecret(paths.secretsDir, name, value),
    open: (name, text) => openSecret(paths.secretsDir, name, text),
  };
  const installedIssueSources = options.installedIssueSources ?? [];
  const installedNames = new Set(installedIssueSources.map(({ definition }) => definition.name));
  const allIssueSources = [
    ...issueSourcePlugins.filter(({ definition }) => !installedNames.has(definition.name)),
    ...installedIssueSources,
  ];
  const linearSource = allIssueSources.find(({ definition }) => definition.name === "linear");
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
      start: (request) =>
        startWorkFromIssue(store, request, {
          workUrl: (key) =>
            options.publicUrl &&
            `${options.publicUrl.replace(/\/+$/, "")}${dashboardIssuePath(key)}`,
          flowsUrl: () => options.publicUrl && dashboardUrl(options.publicUrl, "/workflows"),
        }),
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
      ...options.handlers,
    },
    now,
    owner,
  });
  const issueSources = createIssueSources({
    db: store,
    sources: allIssueSources,
    host: (source) =>
      source !== "linear"
        ? undefined
        : {
            ...(options.sourceFetch ? { fetch: options.sourceFetch } : {}),
            log: journal,
            count: defaultRecorder,
            env: Object.fromEntries(
              [
                "PAWS_WEBHOOKS",
                "LINEAR_TEAM_ID",
                "LINEAR_TEAM",
                "LINEAR_APP_USER_ID",
                "LINEAR_ORGANIZATION_ID",
                "LINEAR_ACCESS_TOKEN",
                "LINEAR_REFRESH_TOKEN",
              ].map((key) => [key, env[key]]),
            ),
            handledStart: async (instance, issueId, eventId) => {
              const event = await store.run((q) =>
                issueProviderEventSteps(q, issueProviderEventKey(instance, eventId)),
              );
              return event?.externalId === issueId && event.outcome === "handled";
            },
            issueHistory: (instance, issueId) =>
              store.run((q) => sourceIssueHistorySteps(q, instance, issueId)),
            savedConfigs: (only) =>
              store.run(function* (q) {
                const installs = yield* issueSourceInstallsSteps(q, only ?? null, source);
                const configs = new Map<string, unknown>();
                for (const { id, state, revokedAt, workspaceId } of installs) {
                  const plugin = allIssueSources.find(
                    ({ definition }) => definition.name === source,
                  );
                  if (state !== "connected" || revokedAt !== null || !plugin) continue;
                  const { open } = installSecrets;
                  configs.set(
                    id,
                    configOf(yield* sourceSettingsSteps(q, plugin.definition, workspaceId, open)),
                  );
                }
                return configs;
              }),
            webhookDeliveries: (instance) =>
              store.run(function* (q) {
                return {
                  lastAt: yield* syncCursorSteps(q, `${source}:webhook`),
                  openWork: yield* sourceWorkOpenSteps(q, instance),
                };
              }),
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
    intake: issueIntake,
    mirror: sessionMirror,
    secrets: installSecrets,
    publicUrl: options.publicUrl,
    ...(options.webhookUrl ? { webhookUrl: options.webhookUrl } : {}),
    ...(options.local ? { local: options.local } : {}),
    placeFacts: (workspaceId) => newIssuePlaces.facts(workspaceId),
    now,
  });
  const newIssuePlaces = createNewIssuePlaces({
    store,
    sources: allIssueSources,
    active: issueSources.activeFor,
    repositoryTracker: options.repositoryTracker,
    repositorySources: issueIntake.repositorySources,
  });
  const trackerInstall = (workspaceId: string) => issueSources.activeFor(workspaceId, "linear");
  const issueStarts = createIssueStarts({
    store,
    sources: allIssueSources,
    active: issueSources.activeFor,
    drain: () => issueIntake.drain(),
    now: now ?? Date.now,
  });
  const linearPath =
    options.linearWebhooks && linearSource?.receive
      ? {
          route: createSourceWebhookRoute({
            source: "linear",
            receive: linearSource.receive.bind(linearSource),
            now,
            workspaceFor: async (organizationId) =>
              organizationId === null
                ? null
                : ((await store.run((q) => linearTrackerWorkspaceSteps(q, organizationId)))?.id ??
                  null),
            plugin: async (request, workspaceId) => {
              const active = trackerInstall(workspaceId);
              if (!active || !(await active.provider.connection()).connected) return null;
              // Security: A signed event sent to another instance cannot attest to that receiver.
              const target = issueWebhookInstance(new URL(request.url).pathname);
              if (target !== null && target !== active.install.instance)
                return new Response(null, { status: 404 });
              return issueIntake.handleWebhook(active.install.instance, request);
            },
            setCursor: (name, cursorMs) => setSyncCursor(store, name, cursorMs),
          }),
        }
      : undefined;
  const intakeWebhooks = {
    handleWebhook: (target: string, request: Request) =>
      linearSource && (target === "linear" || target.startsWith("linear-"))
        ? linearPath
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
    issueStarts,
    newIssuePlaces,
    deliverIssueUpdate,
    sourceProjectOverview: projectOverviewReader((instance) => issueIntake.provider(instance)),
    sourceRepositoryHints: repositoryHintsReader((instance) => issueIntake.provider(instance)),
    sourceRepositorySuggestions: repositorySuggestionReader((instance) =>
      issueIntake.provider(instance),
    ),
    linearSource,
  };
}
