import { ownAgents } from "./plugin-sources";
import { TEST_VMS } from "./vm-providers";
import { TEST_AGENTS, TEST_SIGN_INS } from "./agent-facts";
import { TEST_INFERENCE } from "./inference-catalogue";
import { createGitHubCodeHost } from "../packages/plugin-github/src/host";
import { codeHostGuide } from "../src/plugins";
import { createCostsHandler } from "../src/costs";
import { createRepositoryChecksHandler } from "../src/repository-checks";
import { useMemorySettings } from "../src/config";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyWorkItemEvent,
  beginImplementRun,
  enterMergeQueue,
  insertQueuedItem,
  postgresDb,
  type Db,
  putWorkspaceUser,
  syncWorkspaceMember,
} from "../src/db";
import { createEvidenceStore } from "../src/evidence";
import { createLinearSource } from "../packages/plugin-linear/src/linear";
import { trackerAdministration } from "./trackers";
import { wireSourceHost } from "./wire-sources";

import { handleQuestionAnswer, type QuestionAnswer } from "../src/questions";
import { createRunnerModelCatalog } from "../src/runner-models";
import { startServer, type ServerOptions } from "../src/server";
import { seed } from "./pglite-fixtures";
import { pgliteDb } from "./pglite";
import { screenshotPng } from "./png";
import { createWorkspaceAccess, issueWorkspaceSession, WORKSPACE_COOKIE } from "../src/workspace";

const PNG = screenshotPng(320, 200, [{ x: 40, y: 40, width: 240, height: 120, rgb: 0x7c3aed }]);

export type DashboardFixture = Awaited<ReturnType<typeof startDashboardFixture>>;

export async function startDashboardFixture(
  options: {
    agentSettings?: boolean;
    trackerSettings?: boolean;
    workspaceId?: string;
    initialSettings?: string;
    plugins?: (store: Db, home: string) => import("../src/settings").PluginAdministration;
    issueVmDebug?: (db: Db) => ServerOptions["issueVmDebug"];
    issueVmProviders?: ServerOptions["issueVmProviders"];
    runnerControl?: ServerOptions["runnerControl"];
    readRepositoryConfig?: NonNullable<ServerOptions["agentSettings"]>["readRepositoryConfig"];
    repositoryChecks?: Partial<Parameters<typeof createRepositoryChecksHandler>[0]>;
  } = {},
) {
  const workspaceId = options.workspaceId ?? "workspace";
  const home = mkdtempSync(join(tmpdir(), "paws-dashboard-fixture-"));
  const settings = options.agentSettings
    ? useMemorySettings(home, options.initialSettings)
    : undefined;
  let statements = 0;
  const pg = await pgliteDb({ logger: { logQuery: () => void statements++ } });
  const db = postgresDb(pg, TEST_AGENTS, TEST_VMS, TEST_SIGN_INS, undefined, TEST_INFERENCE);
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: workspaceId, linearOrganizationId: "org", name: "Workspace", createdAt: 0 }),
  );
  await putWorkspaceUser(db, {
    id: "member",
    linearUserId: "member",
    name: "Member",
    email: "m@x.test",
  });
  let teamIds = ["team"];
  const sync = async () =>
    await syncWorkspaceMember(db, {
      workspaceId,
      userId: "member",
      role: "member",
      active: true,
      teamIds,
      now: Date.now(),
    });
  await sync();
  await putWorkspaceUser(db, {
    id: "admin",
    linearUserId: "admin",
    name: "Admin",
    email: "a@x.test",
  });
  await syncWorkspaceMember(db, {
    workspaceId,
    userId: "admin",
    role: "admin",
    active: true,
    teamIds: ["team"],
    now: Date.now(),
  });
  const evidenceDir = join(home, "evidence");
  const store = createEvidenceStore({ store: db, root: evidenceDir });
  const answers: Parameters<QuestionAnswer>[0][] = [];
  const runs: Record<string, string> = {};
  const evidence: Record<string, string> = {};
  for (const [item, session, team] of [
    ["PAS-1", "session-mine", "team"],
    ["PAS-2", "session-other", "other-team"],
  ] as const) {
    await seed(db, (q) =>
      q.orm.insert(q.t.linearSession).values({
        sessionId: session,
        organizationId: "org",
        oauthClientId: "fixture",
        appUserId: "app",
        teamId: team,
        installationObservedAt: 1,
        createdAt: 0,
      }),
    );
    await insertQueuedItem(db, {
      id: item,
      sessionKey: session,
      title: `Fixture ${item}`,
      now: Date.now(),
    });
    runs[item] = (await beginImplementRun(db, item, Date.now())).run.id;
    await applyWorkItemEvent(db, item, "blocking_question");
    await seed(db, (q) =>
      q.orm.insert(q.t.question).values({
        id: `q-${item}`,
        itemId: item,
        sessionId: session,
        body: "Which way?",
        status: "open",
        createdAt: 1,
      }),
    );
    const saved = await store.save({
      itemId: item,
      runId: runs[item],
      checkId: "visual-proof",
      attempt: 1,
      displayName: `${item}.png`,
      headCommit: "c".repeat(40),
      source: new Blob([PNG]),
    });
    evidence[item] = saved.id;
  }
  for (const [item, session] of [
    ["PAS-3", "session-mine"],
    ["PAS-4", "session-other"],
  ] as const) {
    await insertQueuedItem(db, {
      id: item,
      sessionKey: session,
      title: `Fixture ${item}`,
      now: Date.now(),
    });
    const head = (await beginImplementRun(db, item, Date.now())).run.id
      .padEnd(40, "0")
      .slice(0, 40);
    await enterMergeQueue(db, item, {
      phase: "merge_queue",
      baseSha: head,
      wipCommit: head,
    });
  }
  const clock = Date.now();
  const reservation = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = reservation.port!;
  await reservation.stop(true);
  const origin = `http://127.0.0.1:${port}`;
  const access = createWorkspaceAccess({
    store: db,
    publicUrl: origin,
    clientId: "fixture",
    githubAttributionClient: { clientId: "fixture", clientSecret: "synthetic" },
    codeHost: codeHostGuide(createGitHubCodeHost()),
  });
  const tracker = options.trackerSettings
    ? await wireSourceHost(db, {
        issueSources: [
          createLinearSource({
            fetch: async () => {
              throw new Error("Unexpected tracker request.");
            },
          }),
        ],
        paths: { home, secretsDir: join(home, "secrets") },
        publicUrl: origin,
      })
    : undefined;
  const plugins =
    options.plugins?.(db, home) ?? (tracker && trackerAdministration(db, tracker.host));
  const server = startServer({
    issueSources: tracker?.host,
    port,
    hostname: "127.0.0.1",
    db,
    workspaceAccess: access,
    issueVmDebug: options.issueVmDebug?.(db),
    issueVmProviders: options.issueVmProviders,
    runnerModels: createRunnerModelCatalog({ store: db, agents: ownAgents }).browser,
    installedAgents: ownAgents,
    runnerControl: options.runnerControl,
    costs: createCostsHandler(db, () => clock),
    repositoryChecks: createRepositoryChecksHandler({
      store: db,
      mirror: (name) => join(home, name),
      readConfig: async () => ({ vm: { packages: [] } }),
      plugin: async ({ stage }) => ({ label: stage.id }),
      ...options.repositoryChecks,
    }),
    evidenceDir,
    dashboardNow: () => new Date(clock),
    doctor: async () => [
      { name: "git", ok: true, detail: "/usr/bin/git" },
      {
        name: "github-webhook",
        label: "GitHub webhook",
        ok: false,
        detail: "no signed GitHub webhook delivery has arrived",
        fix: "Enable the GitHub App webhook at PAWS_PUBLIC_URL/webhooks/github.",
      },
    ],
    questionAnswers: (request, principal, sessionIds) =>
      handleQuestionAnswer(request, {
        store: db,
        principal,
        sessionIds,
        submit: async (input) => (answers.push(input), "answered"),
      }),
    ...(options.agentSettings || options.readRepositoryConfig || plugins
      ? {
          agentSettings: {
            home,
            plugins,
            readRepositoryConfig: options.readRepositoryConfig,
          },
        }
      : {}),
  });
  const session = await issueWorkspaceSession(db, {
    workspaceId,
    userId: "member",
    now: Date.now(),
  });
  const admin = await issueWorkspaceSession(db, {
    workspaceId,
    userId: "admin",
    now: Date.now(),
  });
  return {
    db,
    statements: () => statements,
    origin,
    runs,
    evidence,
    answers,
    csrfToken: session.session.csrfToken,
    cookie: `${WORKSPACE_COOKIE}=${session.token}`,
    adminCsrfToken: admin.session.csrfToken,
    adminCookie: `${WORKSPACE_COOKIE}=${admin.token}`,
    sessionToken: session.token,
    fill: (path: string) =>
      path
        .replaceAll("{run}", runs["PAS-1"]!)
        .replaceAll("{evidence}", evidence["PAS-1"]!)
        .replaceAll("{hidden-evidence}", evidence["PAS-2"]!),
    async revoke() {
      teamIds = ["other-team"];
      await sync();
    },
    async close() {
      await server.stop(true);
      await tracker?.intake.stop();
      settings?.release();
      await pg.$client.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}
