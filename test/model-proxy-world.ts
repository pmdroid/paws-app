import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import type { InferenceProtocol } from "../src/core";
import { writeAgentCredentialSteps } from "../src/credentials";
import {
  addProviderKeyAccountSteps,
  agentCredentialCiphertextSteps,
  beginImplementRun,
  bindAgentAccount,
  bindLinearSessionTask,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  insertQueuedItem,
  putWorkspaceUser,
  recordLinearInstallation,
  type Db,
} from "../src/db";
import { setJournalSink } from "../src/journal";
import type { InferenceProvider } from "../src/plugins";
import { createRunnerControl } from "../src/runner-control";
import { openRunnerCoordinator, type RunnerHttpOptions } from "../src/runner-coordinator";
import { RUNNER_TOKEN_HEADER, type RunnerCommand } from "../src/runner-protocol";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import { SERVER_TLS } from "./fixtures/server-tls";
import { inferenceModels, TEST_INFERENCE, testInferenceProviders } from "./inference-catalogue";
import { reportFixtureBindings, seed } from "./pglite-fixtures";
import { repositoryBinding } from "./repository-binding";

export const KEY = "sk-paws-test-0123456789abcdefghij";
export const MODEL = "north/large";
const REPOSITORY = { id: "fixture/repository", baseSha: "a".repeat(40) };

type Limits = NonNullable<RunnerHttpOptions["modelCalls"]>["limits"];
export type Work = {
  commandId: string;
  runId: string;
  grant: string;
  accountId: string;
  account: { accountId: string; bindingId: string };
};
export type Answer = { status: number; body: string; headers: Record<string, unknown> };
export type Sent = {
  body?: string | Uint8Array;
  headers?: Record<string, string>;
  token?: string;
  grant?: string | null;
  method?: string;
};
export type Got = { url: string; headers: Headers; body: string };

/* Security: Offline. The made-up addresses of the providers all lead to one server on this computer. */
function providerServer(answer: (got: Got, signal: AbortSignal) => Response | Promise<Response>) {
  const got: Got[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    error: () => new Response(null, { status: 500 }),
    async fetch(from) {
      const { pathname, search } = new URL(from.url);
      const one = { url: pathname + search, headers: from.headers, body: await from.text() };
      got.push(one);
      return answer(one, from.signal);
    },
  });
  const route = ((url: string, init?: RequestInit) =>
    fetch(url.replace("https://", `http://127.0.0.1:${server.port}/`), init)) as typeof fetch;
  return { got, route, stop: () => server.stop(true) };
}

/* Why: One work item on one runner, whose agent works with a saved key. `server()` is one Paws server, and servers share
 * nothing but the database and the key of its secrets.
 */
export async function modelWorld(
  db: Db,
  options: {
    answer?: Parameters<typeof providerServer>[0];
    providers?: readonly InferenceProvider[];
    route?: typeof fetch | (() => Promise<Response>);
  } = {},
) {
  const cleanups: (() => unknown)[] = [];
  const logged: string[] = [];
  cleanups.push(setJournalSink((line) => logged.push(line)));
  const root = mkdtempSync(join(tmpdir(), "paws-model-proxy-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const secretsDir = join(root, "secrets");
  const upstream = providerServer(options.answer ?? (() => Response.json({ answer: true })));
  cleanups.push(upstream.stop);
  const now = Date.now();
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "org",
    name: "Fixture",
    userId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", now)),
    now,
  });
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspaceRepository)
      .values({ workspaceId: workspace.id, repository: REPOSITORY.id, teamId: "team" }),
  );
  const principal = {
    ...{ workspaceId: workspace.id, userId, role: "admin" as const },
    ...{ authenticatedAt: now, teamIds: [] },
  };
  const control = createRunnerControl({ store: db, disconnect() {} });

  async function addRunner(name = "vm") {
    const { token: code } = await control.createEnrollment(principal, { name });
    const { runnerId, runnerToken } = await control.enroll({ name, token: code });
    await seed(db, (q) =>
      q.orm
        .update(q.t.runner)
        .set({ status: "active", isolation: "issue_vm", lastSeenAt: now })
        .where(eq(q.t.runner.id, runnerId)),
    );
    return { runnerId, token: runnerToken };
  }
  const runner = await addRunner();

  async function saveKey(accountId: string, agent: string, provider: string, key = KEY) {
    await db.transaction(function* (q) {
      const before = yield* agentCredentialCiphertextSteps(q, accountId);
      const data = Buffer.from(JSON.stringify({ kind: "api_key", agent, key })).toString("base64");
      yield* writeAgentCredentialSteps(q, secretsDir, {
        ...{ accountId, runnerId: null, version: (before?.version ?? 0) + 1, now: Date.now() },
        ...{ blob: JSON.stringify([{ path: ".paws/api-key.json", data }]), replaced: true },
        ...{ signInMethod: provider, auth: "api_key" as const },
      });
    });
  }

  async function addAccount(agent: string, provider: string) {
    const accountId = await db.transaction((q) =>
      addProviderKeyAccountSteps(q, {
        ...{ workspaceId: workspace.id, ownerUserId: userId, agent, provider },
        ...{ label: provider, now },
      }),
    );
    await saveKey(accountId, agent, provider);
    const binding = await bindAgentAccount(db, {
      ...{ userId, workspaceId: workspace.id, accountId, runnerId: runner.runnerId, now },
    });
    await seed(db, (q) =>
      q.orm
        .insert(q.t.runnerAgentPolicy)
        .values({ runnerId: runner.runnerId, agent })
        .onConflictDoNothing(),
    );
    await reportFixtureBindings(db, workspace.id, runner.runnerId, now);
    return { accountId, bindingId: binding.id };
  }

  async function server(name: string, settings: { db?: Db; limits?: Limits } = {}) {
    const providers = options.providers ?? testInferenceProviders([KEY]).providers;
    const coordinator = await openRunnerCoordinator({
      db: settings.db ?? db,
      eventKey: Buffer.alloc(32, 7),
      root: join(root, name),
      onError: (error) => logged.push(String(error)),
      enrollment: {
        url: "https://localhost",
        listener: { hostname: "127.0.0.1", port: 0, tls: SERVER_TLS },
      },
      modelCalls: {
        ...{
          providers,
          secretsDir,
          serverId: name,
          fetch: (options.route ?? upstream.route) as typeof fetch,
        },
        limits: settings.limits,
      },
    });
    let stopped: Promise<void> | undefined;
    const stop = () => (stopped ??= coordinator.stop());
    cleanups.push(stop);
    return { coordinator, port: coordinator.enrollmentPort!, stop };
  }
  const main = await server("one");

  /* Why: Without a protocol the key is the one of the agent's own maker. */
  async function startWork(
    agent = "opencode",
    provider = "north",
    protocol: InferenceProtocol | null = "openai-chat",
    id = "item",
  ): Promise<Work> {
    const account = await addAccount(agent, provider);
    if (protocol)
      await seed(db, inferenceModels(provider, { model: MODEL, protocols: [protocol] }));
    const sessionKey = `session-${id}`;
    const item = await insertQueuedItem(db, { id, now, sessionKey });
    const { run } = await beginImplementRun(db, item.id, now);
    await recordLinearInstallation(db, {
      ...{ organizationId: "org", oauthClientId: "client", appUserId: "app" },
      ...{ sessionId: sessionKey, teamId: "team", observedAtMs: now },
    });
    await bindLinearSessionTask(db, sessionKey, item.delegationId, { actorId: "owner" });
    await bindWorkItemRepository(db, item.id, repositoryBinding(REPOSITORY));
    const { revision } = await db
      .run((q) =>
        q.one(
          q.orm
            .select({ revision: q.t.agentAccount.routeRevision })
            .from(q.t.agentAccount)
            .where(eq(q.t.agentAccount.id, account.accountId)),
        ),
      )
      .then((row) => row!);
    const found = TEST_INFERENCE.providers.find(({ name }) => name === provider)!;
    const route = protocol && {
      ...{ accountId: account.accountId, agent, provider, protocol, model: MODEL, revision },
      baseUrl: found.endpoints[protocol]!,
    };
    const command: Extract<RunnerCommand, { type: "run" }> = {
      ...{ id: workspaceId(), type: "run", runnerId: runner.runnerId, workspaceId: workspace.id },
      ...{ runId: run.id, itemId: item.id, generation: 1, issuedAt: now },
      ...{ expiresAt: now + 3_600_000, repository: REPOSITORY, prompt: "Implement fixture." },
      profile: { agent, model: protocol ? MODEL : null },
      account: { ...account, ...(route ? { route } : {}) },
    };
    const { work } = main.coordinator;
    await work.assign(command);
    await work.acknowledge(runner.runnerId, command.id);
    const { token } = await work.issueGrant({
      ...{ runnerId: runner.runnerId, runId: run.id, commandId: command.id, generation: 1 },
    });
    const { accountId } = account;
    return { commandId: command.id, runId: run.id, grant: token, accountId, account };
  }

  async function startHelper({ runId, account }: Work) {
    const { runnerId } = runner;
    await seed(db, (q) =>
      q.orm.insert(q.t.runnerCapacity).values({ runnerId, capacity: 1, conversation: 1 }),
    );
    const { command } = await main.coordinator.helpers.dispatch({
      ...{ runnerId, sessionId: "session-item", purpose: "conversation", account },
      ...{ profile: { agent: "claude", model: null }, prompt: "Talk." },
      conversation: { itemId: "item", runId, resumeSessionId: "native" },
    });
    return command;
  }

  function open(path: string, sent: Sent = {}, port = main.port) {
    const answered = Promise.withResolvers<Answer>();
    const pieces: string[] = [];
    const state = { closed: false };
    const outgoing = request(
      {
        ...{ hostname: "localhost", port, path, ca: SERVER_TLS.cert, agent: false },
        method: sent.method ?? "POST",
        headers: {
          "content-type": "application/json",
          [RUNNER_TOKEN_HEADER]: sent.token ?? runner.token,
          ...(sent.grant ? { authorization: `Bearer ${sent.grant}` } : {}),
          ...(sent.body === undefined
            ? {}
            : { "content-length": String(Buffer.byteLength(sent.body)) }),
          ...sent.headers,
        },
      },
      (response) => {
        response.on("data", (piece: Buffer) => pieces.push(piece.toString()));
        response.on("close", () => {
          state.closed = true;
          const { statusCode: status = 0, headers } = response;
          answered.resolve({ status, body: pieces.join(""), headers });
        });
        response.on("error", () => undefined);
      },
    );
    outgoing.on("error", answered.reject);
    outgoing.on("close", () => (state.closed = true));
    return { outgoing, pieces, state, answered: answered.promise };
  }
  const ask = (path: string, sent: Sent = {}, port?: number) => {
    const call = open(path, sent, port);
    call.outgoing.end(sent.body);
    return call.answered;
  };

  return {
    ...{ db, workspace, userId, principal, runner, main, logged, got: upstream.got },
    ...{ addRunner, saveKey, startWork, startHelper, server, open, ask },
    /* Why: Everything that Paws saved, to look for what may not be in there. */
    async stored() {
      const tables = await db.run(function* (q) {
        const rows: unknown[] = [];
        for (const table of Object.values(q.t))
          if (is(table, PgTable)) rows.push(yield* q.all(q.orm.select().from(table)));
        return rows;
      });
      return JSON.stringify(tables);
    },
    rows: () => db.run((q) => q.all(q.orm.select().from(q.t.modelCall).orderBy(q.t.modelCall.id))),
    async close() {
      for (const cleanup of cleanups.reverse()) await cleanup();
    },
  };
}
export type ModelWorld = Awaited<ReturnType<typeof modelWorld>>;

/* Why: An answer that the test sends piece by piece and can leave open. */
export function slowAnswer(headers: Record<string, string> = {}) {
  const aborted = Promise.withResolvers<void>();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const started = Promise.withResolvers<void>();
  return {
    started: started.promise,
    aborted: aborted.promise,
    send: (text: string) => stream.enqueue(new TextEncoder().encode(text)),
    end: () => stream.close(),
    break: () => stream.error(new Error("broken")),
    answer(_got: Got, signal: AbortSignal) {
      signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
          started.resolve();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream", ...headers } });
    },
  };
}
