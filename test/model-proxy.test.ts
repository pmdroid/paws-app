import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  advanceLinearSessionGenerationSteps,
  applyWorkCommand,
  pruneModelCallsSteps,
  removeAgentAccount,
  setAgentAccountEnabled,
} from "../src/db";
import { workspaceSecret } from "../src/workspace";
import { KEY, MODEL, modelWorld, slowAnswer, type Work } from "./model-proxy-world";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { runnerToken, serveRunners } from "./runner-address";
import { waitFor } from "./wait-for";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function world(options: Parameters<typeof modelWorld>[1] = {}) {
  const { db, close } = await tempStore();
  cleanups.push(close);
  const made = await modelWorld(db, options);
  cleanups.push(made.close);
  return made;
}

const at = (work: Work, path = "chat/completions") => `/v1/runs/${work.runId}/1/model/${path}`;
const PROMPT = "a private prompt";
const chat = JSON.stringify({ model: MODEL, messages: [{ role: "user", content: PROMPT }] });
const NOT_SENT = "x-paws-not-sent";

test("a request reaches the provider byte for byte with the real key, and the answer streams back", async () => {
  const slow = slowAnswer({ "x-ratelimit-reset": "9", "set-cookie": "a=b" });
  const w = await world({ answer: slow.answer });
  const work = await w.startWork();
  const body = ` {"messages" : [], "model":"${MODEL}", "unknown":1.0}`;
  const call = w.open(at(work), {
    ...{ grant: work.grant, body },
    headers: { "x-stainless-lang": "js", cookie: "a=b", "user-agent": "agent" },
  });
  call.outgoing.end(body);
  await slow.started;
  slow.send("data: one\n\n");
  await waitFor(() => call.pieces.join("") === "data: one\n\n");
  expect(await w.rows()).toMatchObject([{ state: "open", endedAt: null, model: MODEL }]);
  slow.send(`data: ${KEY.slice(0, 9)}`);
  slow.send(`${KEY.slice(9)}\n\n`);
  slow.end();
  const answer = await call.answered;
  expect(answer).toMatchObject({
    status: 200,
    body: "data: one\n\ndata: [removed by Paws]\n\n",
    headers: { "content-type": "text/event-stream", "x-ratelimit-reset": "9" },
  });
  expect(answer.headers["set-cookie"]).toBeUndefined();
  expect(w.got).toHaveLength(1);
  const { headers, ...got } = w.got[0]!;
  expect(got).toEqual({ url: "/north.example/api/v1/chat/completions", body });
  expect(headers.get("authorization")).toBe(`Bearer ${KEY}`);
  expect(headers.get("user-agent")).toBe("agent");
  for (const name of ["x-stainless-lang", "cookie", "x-paws-runner-token"])
    expect(headers.get(name)).toBeNull();
  await waitFor(async () => (await w.rows())[0]?.state === "done");
  expect(await w.rows()).toMatchObject([
    { httpStatus: 200, provider: "north", agent: "opencode", serverId: "one", keyRevision: 1 },
  ]);
});

test("the key of the agent's own maker pays for each of its models", async () => {
  const w = await world();
  const work = await w.startWork("claude", "anthropic", null);
  const body = JSON.stringify({ model: "claude-small", messages: [] });
  const sent = { grant: work.grant, body, headers: { "x-stainless-lang": "js" } };
  expect((await w.ask(at(work, "v1/messages?beta=true"), sent)).status).toBe(200);
  expect((await w.ask(at(work, "v1/messages/count_tokens"), sent)).status).toBe(200);
  expect(w.got.map(({ url }) => url)).toEqual([
    "/anthropic.example/v1/messages?beta=true",
    "/anthropic.example/v1/messages/count_tokens",
  ]);
  expect(w.got[0]!.headers.get("x-stainless-lang")).toBe("js");
  expect((await w.ask(at(work, "responses"), sent)).status).toBe(403);
  expect(w.got).toHaveLength(2);
});

test("a wrong grant, run, generation, runner or account gets nothing sent", async () => {
  const w = await world();
  const work = await w.startWork();
  const other = await w.addRunner("other");
  const sent = { grant: work.grant, body: chat };
  const asks: [string, Parameters<typeof w.ask>[1], number][] = [
    [at(work), { body: chat }, 401],
    [at(work), { ...sent, grant: workspaceSecret() }, 403],
    [`/v1/runs/other/1/model/chat/completions`, sent, 403],
    [`/v1/runs/${work.runId}/2/model/chat/completions`, sent, 403],
    [at(work), { ...sent, token: other.token }, 403],
    [at(work), { ...sent, token: workspaceSecret() }, 403],
    [`/v1/helpers/${work.commandId}/model/chat/completions`, sent, 403],
    [at(work, "responses"), sent, 403],
  ];
  for (const [path, request, status] of asks)
    expect([path, (await w.ask(path, request)).status]).toEqual([path, status]);
  const input = { workspaceId: w.workspace.id, accountId: work.accountId, now: Date.now() };
  await setAgentAccountEnabled(w.db, { ...input, enabled: false });
  expect((await w.ask(at(work), sent)).status).toBe(403);
  await setAgentAccountEnabled(w.db, { ...input, enabled: true });
  expect((await w.ask(at(work), sent)).status).toBe(200);
  await removeAgentAccount(w.db, input);
  expect((await w.ask(at(work), sent)).status).toBe(403);
  expect(w.got).toHaveLength(1);
  expect(await w.rows()).toHaveLength(1);
});

test("a plan never goes through Paws", async () => {
  const w = await world();
  const work = await w.startWork("claude", "anthropic", null);
  await seed(w.db, (q) =>
    q.orm
      .update(q.t.agentAccount)
      .set({ auth: "subscription" })
      .where(eq(q.t.agentAccount.id, work.accountId)),
  );
  const body = JSON.stringify({ model: "claude-small" });
  expect((await w.ask(at(work, "v1/messages"), { grant: work.grant, body })).status).toBe(403);
  expect(w.got).toEqual([]);
});

test("every other address is not found", async () => {
  const w = await world();
  const work = await w.startWork();
  const sent = { grant: work.grant, body: chat };
  for (const path of ["v1/models", "chat/completions?beta=true", "chat/completions/", "..%2fx"])
    expect([path, (await w.ask(at(work, path), sent)).status]).toEqual([path, 404]);
  expect((await w.ask(at(work), { grant: work.grant, method: "GET" })).status).toBe(404);
  expect(w.got).toEqual([]);
});

test("a refused request is refused before the key is opened", async () => {
  const w = await world();
  const work = await w.startWork();
  // Why: A key that can't be opened answers anything but 400, so each 400 came before it.
  await seed(w.db, (q) =>
    q.orm
      .update(q.t.secret)
      .set({ ciphertext: "broken" })
      .where(eq(q.t.secret.name, `agent-account-${work.accountId}`)),
  );
  const ask = (body: string, headers?: Record<string, string>) =>
    w.ask(at(work), { grant: work.grant, body, headers });
  for (const body of [
    JSON.stringify({ model: "another" }),
    JSON.stringify({ model: MODEL, store: true }),
    JSON.stringify({ model: MODEL, example_refused: 1 }),
    `{"model":"another","model":"${MODEL}"}`,
    "[]",
  ]) {
    const answer = await ask(body);
    expect([body, answer.status, answer.headers[NOT_SENT]]).toEqual([body, 400, "1"]);
  }
  expect((await ask(chat, { "content-encoding": "gzip" })).status).toBe(415);
  expect(new Set((await w.rows()).map(({ state }) => state))).toEqual(new Set(["refused"]));
  expect((await ask(chat)).status).toBe(403);
  expect(w.got).toEqual([]);
});

test("a key that changed during a turn makes the next call 403, and the open one ends normally", async () => {
  const slow = slowAnswer();
  const w = await world({ answer: slow.answer });
  const work = await w.startWork("claude", "anthropic", null);
  const body = JSON.stringify({ model: "claude-small" });
  const first = w.ask(at(work, "v1/messages"), { grant: work.grant, body });
  await slow.started;
  await w.saveKey(work.accountId, "claude", "anthropic", `${KEY}-new`);
  expect((await w.ask(at(work, "v1/messages"), { grant: work.grant, body })).status).toBe(403);
  slow.send("whole");
  slow.end();
  expect(await first).toMatchObject({ status: 200, body: "whole" });
  expect(w.got).toHaveLength(1);
});

test("a key that changes while the request arrives is not used", async () => {
  const w = await world();
  const work = await w.startWork();
  const call = w.open(at(work), {
    grant: work.grant,
    headers: { "content-length": String(chat.length) },
  });
  call.outgoing.write(chat.slice(0, 5));
  await waitFor(async () => (await w.rows()).length === 1);
  await w.saveKey(work.accountId, "opencode", "north", `${KEY}-new`);
  call.outgoing.end(chat.slice(5));
  expect((await call.answered).status).toBe(403);
  expect(w.got).toEqual([]);
});

test("a request needs a size, arrives in time and waits for room in memory", async () => {
  const w = await world();
  const work = await w.startWork();
  const unsized = w.open(at(work), {
    grant: work.grant,
    headers: { "transfer-encoding": "chunked" },
  });
  unsized.outgoing.end(chat);
  expect((await unsized.answered).status).toBe(411);

  const small = await w.server("small", { limits: { serverBodies: 1_000, arrivalMs: 400 } });
  const late = w.open(
    at(work),
    { grant: work.grant, headers: { "content-length": "900" } },
    small.port,
  );
  late.outgoing.write("{");
  await waitFor(async () => (await w.rows()).some(({ serverId }) => serverId === "small"));
  const full = await w.ask(at(work), { grant: work.grant, body: chat.padEnd(200) }, small.port);
  expect([full.status, full.headers[NOT_SENT]]).toEqual([503, "1"]);
  expect((await late.answered).status).toBe(408);
  const next = await w.ask(at(work), { grant: work.grant, body: chat.padEnd(200) }, small.port);
  expect(next.status).toBe(200);
  expect(w.got).toHaveLength(1);
});

test("a redirect and a compressed answer are not passed on", async () => {
  const answers = [
    new Response(null, { status: 307, headers: { location: "http://127.0.0.1:1/" } }),
    new Response(Bun.gzipSync(KEY), { headers: { "content-encoding": "gzip" } }),
  ];
  const w = await world({ answer: () => answers.shift()! });
  const work = await w.startWork();
  for (const httpStatus of [307, 200]) {
    const answer = await w.ask(at(work), { grant: work.grant, body: chat });
    expect([answer.status, answer.headers.location, answer.headers[NOT_SENT]]).toEqual([
      ...[502, undefined, undefined],
    ]);
    await waitFor(async () => (await w.rows()).at(-1)?.state === "failed");
    expect((await w.rows()).at(-1)).toMatchObject({ httpStatus });
  }
  expect(w.got).toHaveLength(2);
});

test("a 401 marks the account as broken only while its key is the one that was sent", async () => {
  const gate = Promise.withResolvers<void>();
  const w = await world({
    async answer() {
      await gate.promise;
      return Response.json({ error: `bad key ${KEY}` }, { status: 401 });
    },
  });
  const health = () => w.db.run((q) => q.all(q.orm.select().from(q.t.agentAccountHealth)));
  const work = await w.startWork();
  const first = w.ask(at(work), { grant: work.grant, body: chat });
  await waitFor(() => w.got.length === 1);
  await w.saveKey(work.accountId, "opencode", "north", `${KEY}-new`);
  gate.resolve();
  expect(await first).toMatchObject({
    status: 401,
    body: JSON.stringify({ error: "bad key [removed by Paws]" }),
  });
  expect(await health()).toEqual([]);

  const next = await world({ answer: () => new Response(null, { status: 401 }) });
  const other = await next.startWork();
  expect((await next.ask(at(other), { grant: other.grant, body: chat })).status).toBe(401);
  expect(
    await next.db.run((q) => q.all(q.orm.select().from(q.t.agentAccountHealth))),
  ).toMatchObject([{ kind: "auth", state: "auth_required" }]);
});

test("an answer that breaks or that the runner leaves is cut, and the provider is told", async () => {
  const slow = [slowAnswer(), slowAnswer()];
  let next = 0;
  const w = await world({ answer: (...got) => slow[next++]!.answer(...got) });
  const work = await w.startWork();
  const open = async (index: number) => {
    const call = w.open(at(work), { grant: work.grant, body: chat });
    call.answered.catch(() => undefined);
    call.outgoing.on("error", () => undefined);
    call.outgoing.end(chat);
    await slow[index]!.started;
    slow[index]!.send("part");
    await waitFor(() => call.pieces.length > 0);
    return call;
  };
  const broken = await open(0);
  slow[0]!.break();
  await waitFor(() => broken.state.closed);
  const left = await open(1);
  left.outgoing.destroy();
  await slow[1]!.aborted;
  await waitFor(async () => (await w.rows()).every(({ state }) => state === "cut"));
  expect(await w.rows()).toHaveLength(2);
});

test("a call that ends just before its answer comes is closed too", async () => {
  const sent = Promise.withResolvers<void>();
  const w = await world({
    route: (async (_url: string, init: RequestInit) => {
      const ended = new Promise((resolve) => init.signal!.addEventListener("abort", resolve));
      sent.resolve();
      await ended;
      return new Response(new ReadableStream());
    }) as unknown as typeof fetch,
  });
  const work = await w.startWork();
  const call = w.open(at(work), { grant: work.grant, body: chat });
  call.answered.catch(() => undefined);
  call.outgoing.end(chat);
  await sent.promise;
  call.outgoing.destroy();
  await waitFor(async () => (await w.rows())[0]?.state === "cut");
});

test("a provider that can't be reached says that nothing was sent", async () => {
  const gone = Bun.serve({ port: 0, fetch: () => new Response() });
  const address = `http://127.0.0.1:${gone.port}`;
  await gone.stop(true);
  const w = await world({ route: () => fetch(address, { method: "POST" }) });
  const work = await w.startWork();
  const answer = await w.ask(at(work), { grant: work.grant, body: chat });
  expect([answer.status, answer.headers[NOT_SENT]]).toEqual([502, "1"]);
  await waitFor(async () => (await w.rows())[0]?.state === "failed");
});

test("a helper's command can use its account until it ends", async () => {
  const w = await world();
  const work = await w.startWork("claude", "anthropic", null);
  const { helpers } = w.main.coordinator;
  const command = await w.startHelper(work);
  const path = `/v1/helpers/${command.id}/model/v1/messages`;
  const body = JSON.stringify({ model: "claude-small" });
  expect((await w.ask(path, { body })).status).toBe(403);
  await helpers.acknowledge(w.runner.runnerId, command.id);
  expect((await w.ask(path, { body })).status).toBe(200);
  const other = await w.addRunner("other");
  expect((await w.ask(path, { body, token: other.token })).status).toBe(403);
  await helpers.finish(command.id);
  expect((await w.ask(path, { body })).status).toBe(403);
  expect(w.got).toHaveLength(1);
  expect(await w.rows()).toMatchObject([{ runId: null, generation: null, commandId: command.id }]);
});

test("a stopped conversation ends its helper's open call", async () => {
  const slow = slowAnswer();
  const w = await world({ answer: slow.answer });
  const work = await w.startWork("claude", "anthropic", null);
  const { id } = await w.startHelper(work);
  await w.main.coordinator.helpers.acknowledge(w.runner.runnerId, id);
  const body = JSON.stringify({ model: "claude-small" });
  const call = w.open(`/v1/helpers/${id}/model/v1/messages`, { body });
  call.answered.catch(() => undefined);
  call.outgoing.end(body);
  await slow.started;
  slow.send("part");
  await waitFor(() => call.pieces.length > 0);
  await w.db.transaction((q) =>
    advanceLinearSessionGenerationSteps(q, "session-item", { stop: true }),
  );
  await slow.aborted;
  await waitFor(() => call.state.closed);
  await waitFor(async () => (await w.rows())[0]?.state === "cut");
});

test("no log, row or answer holds the key, a prompt or an answer", async () => {
  const w = await world({
    answer: ({ body }) => Response.json({ answer: "a private answer", body, key: KEY }),
  });
  const work = await w.startWork();
  const good = await w.ask(at(work), { grant: work.grant, body: chat });
  const refused = JSON.stringify({ model: `${PROMPT}`, messages: [] });
  const bad = await w.ask(at(work), { grant: work.grant, body: refused });
  const broken = await w.ask(at(work), { grant: work.grant, body: `{"${PROMPT}` });
  await waitFor(async () => (await w.rows()).every(({ state }) => state !== "open"));
  expect(good.body).not.toContain(KEY);
  expect(bad.body + broken.body).not.toContain(PROMPT);
  for (const text of [await w.stored(), w.logged.join("\n")])
    for (const secret of [KEY, PROMPT, "a private answer", work.grant])
      expect(text.includes(secret)).toBe(false);
});

test("a stopped run gets no further call, and old rows go", async () => {
  const w = await world();
  const work = await w.startWork();
  expect((await w.ask(at(work), { grant: work.grant, body: chat })).status).toBe(200);
  await waitFor(async () => (await w.rows())[0]?.state === "done");
  const requestedAt = Date.now();
  expect(
    await applyWorkCommand(w.db, {
      type: "stop",
      itemId: "item",
      requestedAt,
      source: "dashboard",
    }),
  ).toMatchObject({ applied: true });
  expect((await w.ask(at(work), { grant: work.grant, body: chat })).status).toBe(403);
  const prune = (cutoff: number) => w.db.run((q) => pruneModelCallsSteps(q, cutoff, 10));
  expect(await prune(requestedAt - 60_000)).toBe(0);
  expect(await prune(Date.now() + 1)).toBe(2);
});

test("a silent model call outlives the limit of other requests and ends at its own", async () => {
  const silent = Promise.withResolvers<void>();
  const ended: string[] = [];
  const listener = await serveRunners({
    authorize: async () => ({ id: "runner" }),
    idleMs: { request: 30, gitRead: 300 },
    async route(request) {
      const { pathname } = new URL(request.url);
      request.signal.addEventListener("abort", () => {
        ended.push(pathname);
        if (pathname.includes("/model/")) silent.resolve();
      });
      return new Response(
        new ReadableStream({ start: (stream) => stream.enqueue(Buffer.from("a")) }),
      );
    },
  });
  cleanups.push(() => listener.stop());
  for (const path of ["/v1/runs/run/1/model/responses", "/v1/other"])
    void fetch(`${listener.origin}${path}`, {
      method: "POST",
      headers: { "x-paws-runner-token": runnerToken() },
      tls: { rejectUnauthorized: false },
    })
      .then((answer) => answer.text())
      .catch(() => undefined);
  await silent.promise;
  expect(ended).toEqual(["/v1/other", "/v1/runs/run/1/model/responses"]);
});
