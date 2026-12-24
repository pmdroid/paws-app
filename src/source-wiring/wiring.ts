import { experimentalSettings, type EnvSource, type PawsPaths } from "../config";
import type { ConnectionChangedEvent, IssueClosedEvent } from "../core";
import { openSecret, sealSecret } from "../credentials";
import {
  claimLinearDeliverySteps,
  copyLinearStateToPluginSteps,
  issueSourceInstallSteps,
  linearTrackerWorkspaceSteps,
  linearQuestionMirrorSteps,
  linearWorkspaceIdsSteps,
  releaseClosedIssueBlockerSteps,
  effectiveLinearPluginPathSteps,
  recordLinearWatchSteps,
  workspaceForOrganizationSteps,
  type Db,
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
  createLinearPathRouter,
  recordEndedLinearSends,
  createLinearSource,
  gateLinearSource,
  isLinearSource,
  isLinearSourceInstance,
  readStoredToken,
  type LinearActivityDetail,
  type LinearAuth,
} from "../linear";
import { dashboardUrl } from "../dashboard-links";
import type { IssueProviderInstance, IssueSource } from "../plugins";
import { createSessionMirror, type SessionMirrorActs } from "../session-mirror";
import { linearWebhookSecret } from "../settings";
import { createBlockerHolds } from "./blocker-holds";
import { issueUpdateDeliverer } from "./issue-updates";
import { projectOverviewReader } from "./project-overview";
import { repositorySuggestionReader } from "./repository-suggestions";
import { refreshWorkFromIssue, startWorkFromIssue } from "../work-start";

export type SourceWiringOptions = {
  store: Db;
  paths: Pick<PawsPaths, "home" | "secretsDir">;
  env: EnvSource;
  publicUrl: string | null;
  runsJobs: boolean;
  acts: SessionMirrorActs;
  /** Closes the open work of an issue that closed in its source. */
  closeIssue: (closed: IssueClosedEvent) => Promise<void>;
  /** Reads people's access again when a source's connection changed it. */
  connectionChanged: (changed: ConnectionChangedEvent) => Promise<void>;
  issueProviders?: readonly IssueProviderInstance[];
  issueSources?: readonly IssueSource[];
  githubSignIn?: boolean;
  linearPlugin?: boolean;
  linearWebhooks: boolean;
  linearClient: Parameters<typeof createLinearAuth>[0]["client"];
  linearFetch?: typeof fetch;
  /** Which "Linear updates" level shows a session entry, by its kind and the key it was posted under. */
  activityDetail: LinearActivityDetail;
  /** The first release that has a merge, and whether the running Paws has it. */
  releases?: RunnerReleases;
  deployed?: RunningDeploy;
  /** Replaces single core handlers, for a test of one intake detail. */
  handlers?: Partial<IssueIntakeHandlers>;
  secrets?: IssueSourceSecrets;
  now?: () => number;
  owner?: string;
};

export async function createSourceWiring(options: SourceWiringOptions) {
  const { store, paths, env } = options;
  const providers = options.issueProviders ?? [];
  const { now, owner } = options;
  // The source plugins Paws ships are offered while the experimental plugin system is on.
  const issueSourcePlugins =
    options.issueSources ??
    (experimentalSettings(paths.home).pluginSystem
      ? (await import("../plugins")).builtinIssueSources()
      : []);
  // What a source plugin's session mirror sends back is applied as the same act on the session page.
  const sessionMirror = createSessionMirror({
    db: store,
    providers,
    works: options.runsJobs,
    acts: options.acts,
    now,
  });
  // Whether a workspace's Linear deliveries go to the plugin: its own choice or the default.
  const onLinearPluginPath = async (workspaceId: string) =>
    (await store.run((q) => effectiveLinearPluginPathSteps(q, workspaceId))).mode === "plugin";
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
  // Both paths use the old path's one token while it is kept as a way back.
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
          sharedAuth: () => (options.githubSignIn ? null : linearAuthFacade),
          sharedWebhookSecret: () => linearWebhookSecret(store, paths.home, env),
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
  if (!options.githubSignIn && linearSource && (await linearAuthFacade.hasToken()))
    await adoptNewLinearWorkspaces();
  /** The setup link connects Linear before the plugin runs, so the plugin takes that connection. */
  async function adoptNewLinearWorkspaces() {
    await store.transaction(function* (q) {
      for (const id of yield* linearWorkspaceIdsSteps(q)) {
        if ((yield* effectiveLinearPluginPathSteps(q, id)).mode !== "plugin") continue;
        // An install that an admin disconnected stays disconnected.
        if ((yield* issueSourceInstallSteps(q, id, "linear")) !== null) continue;
        yield* copyLinearStateToPluginSteps(q, id, (now ?? Date.now)());
      }
    });
  }
  const allIssueSources = [
    ...issueSourcePlugins,
    ...(linearSource ? [gateLinearSource(linearSource, onLinearPluginPath)] : []),
  ];
  const blockerHolds = createBlockerHolds({
    store,
    provider: (instance) => issueIntake?.provider(instance),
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
              // A Linear start that the old path already took stays there.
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
              // The issue is still open, so work that waits for it keeps waiting.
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
          secrets: options.secrets ?? {
            seal: (name, value) => sealSecret(paths.secretsDir, name, value),
            open: (name, text) => openSecret(paths.secretsDir, name, text),
          },
          publicUrl: options.publicUrl,
          now,
        })
      : null;
  // The plugin path takes a workspace's deliveries once its Linear install is connected and served.
  const linearInstanceFor = async (workspaceId: string | null): Promise<string | null> => {
    if (workspaceId === null || !linearSource || !issueSources) return null;
    const install = linearSource.install(workspaceId);
    if (install === null || !(await install.connection()).connected) return null;
    return install.instance;
  };
  const linearPath = options.linearWebhooks
    ? createLinearPathRouter({
        pluginOnly: options.githubSignIn,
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
        },
      })
    : undefined;
  // The Integrations page also advertises the install URL. Standalone deliveries
  // there must pass the same signature and organization checks as /webhooks/linear.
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
    deliverIssueUpdate,
    sourceProjectOverview: projectOverviewReader((instance) => issueIntake?.provider(instance)),
    sourceRepositorySuggestions: repositorySuggestionReader((instance) =>
      issueIntake?.provider(instance),
    ),
    /** The Linear source in use. A Linear sign-in links its account through it. */
    linearSource: allIssueSources.find(isLinearSource) ?? null,
  };
}
