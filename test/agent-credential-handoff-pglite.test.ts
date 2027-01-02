import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentAuth } from "../src/agent-auth";
import { fakeCodexOAuth } from "../src/agent-auth/fake";
import {
  agentCredentialAuth,
  readAgentCredentialSteps,
  writeAgentCredentialSteps,
} from "../src/credentials";
import {
  agentAccountOverviewSteps,
  assignRunnerWorkSteps,
  bindAgentAccountSteps,
  createAgentAccountSteps,
  insertIssueVmSteps,
  nextRoutineHealthCommandSteps,
  putWorkspaceUser,
  recordRunnerAccountCapabilitySteps,
  setAgentAccountSignInMethodSteps,
  setIssueVmProbesSteps,
  setIssueVmRunnerSteps,
  writeAgentAuthSteps,
} from "../src/db";
import { setJournalSink } from "../src/journal";
import { onTmpfs, runnerAgentCredentials, runnerAccountHome } from "../src/runner-execution";
import { createRunnerHealth } from "../src/runner-health";
import { createRunnerModels } from "../src/runner-models";
import { bindingReadinessSteps, resolveRunnerAccountSteps } from "../src/runner-placement";
import {
  RUNNER_MEMORY_ACCOUNT_PROTOCOL,
  RunnerCommandSchema,
  RunnerWorkFencedError,
  runnerCommandEnvelope,
  SIGN_IN_REFUSED,
  type RunnerAgentCredentialFiles,
  type RunnerCommand,
} from "../src/runner-protocol";
import { createRunnerWork, createRunnerWorkHttp } from "../src/runner-work";
import {
  describePglite,
  insertWorkItemSteps,
  seed,
  withoutForeignKeys,
  type PgliteTestDb,
} from "./pglite-fixtures";
import { createCodexProvider, ownAgent, ownAgents } from "./plugin-sources";
import { seedRunner, seedCommand } from "./runner-rows";
import { waitFor } from "./wait-for";

const NOW = 1_800_000_000_000;
const open: PgliteTestDb[] = [];
const dirs: string[] = [];
const closing: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
  for (const handle of open.splice(0)) await handle.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function fixture(db: PgliteTestDb["db"]) {
  await withoutForeignKeys(db);
  await putWorkspaceUser(db, {
    id: "owner",
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const secretsDir = mkdtempSync(join(tmpdir(), "paws-credential-handoff-"));
  dirs.push(secretsDir);
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.workspace).values({
        id: "acme",
        linearOrganizationId: "acme",
        name: "acme",
        createdAt: 0,
      }),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: "acme",
        userId: "owner",
        role: "admin",
        source: "manual",
        active: 1,
        checkedAt: 0,
      }),
  );
  for (const runnerId of ["one", "two"]) await seedRunner(db, runnerId, { lastSeenAt: NOW });
  let clock = NOW;
  const now = () => clock;
  const fake = fakeCodexOAuth(now);
  closing.push(fake.close);
  const auth = createAgentAuth({
    store: db,
    secretsDir,
    providers: [createCodexProvider(fake.issuer, now), ownAgent("claude")],
    now,
  });
  const work = createRunnerWork({
    store: db,
    eventKey: randomBytes(32),
    secretsDir,
    agents: ownAgents(),
    now,
    renewSignIn: (accountId) => auth.renew(accountId),
  });
  const http = createRunnerWorkHttp(work);
  const store = async (accountId: string, version: number, files: Files) => {
    const device = files.find(({ path }) => path === ".codex/auth.json");
    expect(
      await db.transaction((q) =>
        writeAgentCredentialSteps(q, secretsDir, {
          accountId,
          runnerId: null,
          version,
          blob: JSON.stringify(files),
          auth: agentCredentialAuth(files),
          signInMethod: device ? "device" : undefined,
          now: clock,
          replaced: version > 1,
        }),
      ),
    ).toBe("written");
    // Why: A device sign-in in Paws records when its access ends, so that Paws renews it in time.
    const claims = /"access_token":"e30\.([^."]+)/.exec(decode(files))?.[1];
    if (claims)
      await db.transaction((q) =>
        writeAgentAuthSteps(
          q,
          accountId,
          JSON.stringify({
            state: "signed-in",
            version,
            expiresAt: JSON.parse(Buffer.from(claims, "base64url").toString()).exp * 1000,
            nextPoll: 0,
            failures: 0,
            retryAt: 0,
            health: "ok",
          }),
        ),
      );
  };
  return {
    db,
    secretsDir,
    fake,
    auth,
    work,
    http,
    now,
    store,
    advance: (ms: number) => (clock += ms),
    keyOf: (accountId: string, provider: string) =>
      db.run((q) => setAgentAccountSignInMethodSteps(q, accountId, provider)),
    stored: async (accountId: string) =>
      (await db.run((q) => readAgentCredentialSteps(q, secretsDir, accountId)))!,
    ask: (runnerId: string, body: object) =>
      http(
        new Request("https://runner/v1/agent-credentials/refresh", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        runnerId,
      ),
    async issueVm(runnerId: string, ...agents: string[]) {
      const spec = { vcpus: 2, memoryGb: 4, diskGb: null, packages: [] };
      const id = await db.transaction(function* (q) {
        yield* insertWorkItemSteps(q, "item", NOW);
        yield* q.exec(
          q.orm
            .update(q.t.runner)
            .set({ isolation: "issue_vm" })
            .where(eq(q.t.runner.id, runnerId)),
        );
        yield* recordRunnerAccountCapabilitySteps(
          q,
          runnerId,
          { protocol: RUNNER_MEMORY_ACCOUNT_PROTOCOL, bindings: [] },
          NOW,
        );
        const vm = yield* insertIssueVmSteps(q, {
          workspaceId: "acme",
          itemId: "item",
          memberUserId: "owner",
          provider: "host",
          spec: {
            ...spec,
            probeAgent: agents[0]!,
            probeProfiles: agents.map((agent) => ({ agent, model: null })),
          },
          now: NOW,
        });
        yield* setIssueVmRunnerSteps(q, { id: vm, runnerId });
        return vm;
      });
      return (...next: string[]) =>
        db.transaction((q) =>
          setIssueVmProbesSteps(q, {
            id,
            probeAgent: next[0]!,
            probeProfiles: next.map((agent) => ({ agent, model: null })),
          }),
        );
    },
    renewals: () => fake.calls.filter((path) => path === "/oauth/token").length,
    async account(agent: "claude" | "codex", files: Files) {
      const { id: accountId } = await db.transaction((q) =>
        createAgentAccountSteps(q, {
          ownerUserId: "owner",
          workspaceId: "acme",
          agent,
          now: NOW,
        }),
      );
      await store(accountId, 1, files);
      const on = async (runnerId: string) => {
        const { id: bindingId } = await db.transaction((q) =>
          bindAgentAccountSteps(q, {
            userId: "owner",
            workspaceId: "acme",
            accountId,
            runnerId,
            now: NOW,
          }),
        );
        const commandId = `${runnerId}-${accountId}`;
        const expiresAt = NOW + 8 * HOUR;
        await seedCommand(db, commandId, {
          runnerId,
          runId: commandId,
          kind: "login_check",
          expiresAt,
        });
        await seed(db, (q) =>
          q.orm.insert(q.t.runnerCommandAccount).values({
            commandId,
            runnerId,
            workspaceId: "acme",
            agent,
            accountId,
            bindingId,
            named: 1,
            recordedAt: NOW,
          }),
        );
        const command = {
          id: commandId,
          type: "login_check",
          runnerId,
          workspaceId: "acme",
          issuedAt: NOW,
          expiresAt,
          agent,
          account: { accountId, bindingId },
        } as RunnerCommand;
        return {
          runnerId,
          bindingId,
          accountId,
          input: { accountId, commandId },
          poll: () => work.attachCredentials(runnerId, [runnerCommandEnvelope(command)]),
          ask: (afterVersion?: number) =>
            work.refreshCredential(runnerId, { accountId, commandId, afterVersion }),
        };
      };
      return [await on("one"), await on("two")] as const;
    },
  };
}
type Files = { path: string; data: string }[];
const HOUR = 3_600_000;
const file = (path: string, body: object): Files => [
  { path, data: Buffer.from(JSON.stringify(body)).toString("base64") },
];
const codexSignIn = (endsAt: number, refresh_token = "refresh-secret") =>
  file(".codex/auth.json", {
    auth_mode: "chatgpt",
    tokens: {
      access_token: `e30.${Buffer.from(JSON.stringify({ exp: endsAt / 1000 })).toString("base64url")}.x`,
      id_token: "e30.e30.x",
      refresh_token,
    },
  });
const claudeSignIn = (expiresAt: number, refreshToken: string | null = "renewal") =>
  file(".claude/.credentials.json", {
    claudeAiOauth: { accessToken: "access", refreshToken, expiresAt },
  });
const decode = (files: Files | undefined) =>
  (files ?? []).map(({ data }) => Buffer.from(data, "base64").toString()).join();

describePglite((connect) => {
  const opened = async () => {
    const handle = await connect();
    open.push(handle);
    return fixture(handle.db);
  };
  test("a paused account does not block other routine checks", async () => {
    const handle = await connect();
    open.push(handle);
    const { db } = handle;
    await withoutForeignKeys(db);
    await seedRunner(db, "runner", { lastSeenAt: NOW });
    for (const id of ["first", "second"])
      await seedCommand(db, id, { runnerId: "runner", runId: id, kind: "login_check" });
    const ordinal = (id: string) =>
      db.run((q) =>
        q.one(
          q.orm
            .select({ ordinal: q.t.runnerCommand.ordinal })
            .from(q.t.runnerCommand)
            .where(eq(q.t.runnerCommand.id, id)),
        ),
      );
    const next = () => db.run((q) => nextRoutineHealthCommandSteps(q, "runner", NOW));
    expect(await next()).toBe((await ordinal("first"))!.ordinal);
    await seed(db, (q) =>
      q.orm
        .update(q.t.runnerCommand)
        .set({ acknowledgedAt: NOW })
        .where(eq(q.t.runnerCommand.id, "first")),
    );
    expect(await next()).toBeNull();
  });

  test("an issue VM gets a sign-in only while it keeps sign-ins in memory", async () => {
    const s = await opened();
    const [one] = await s.account("codex", codexSignIn(NOW + HOUR));
    await s.issueVm("one", "codex");
    await seed(s.db, (q) =>
      q.orm
        .delete(q.t.runnerAccountCapability)
        .where(eq(q.t.runnerAccountCapability.runnerId, "one")),
    );
    expect(await one.poll()).toEqual([]);
    await expect(one.ask()).rejects.toThrow(RunnerWorkFencedError);
    await s.db.transaction((q) =>
      recordRunnerAccountCapabilitySteps(
        q,
        "one",
        { protocol: RUNNER_MEMORY_ACCOUNT_PROTOCOL, bindings: [] },
        NOW,
      ),
    );
    const [sent] = await one.poll();
    expect(sent!.credential?.version).toBe(1);
    expect(await one.ask()).toEqual({ state: "ready", ...sent!.credential! } as never);
  });

  test("an issue VM gets sign-ins only of its item's implementer and reviewer", async () => {
    const s = await opened();
    const key = (agent: string) =>
      file(".paws/api-key.json", { kind: "api_key", agent, key: "fake" });
    const [claude] = await s.account("claude", key("claude"));
    const [codex, elsewhere] = await s.account("codex", key("codex"));
    const [fallback] = await s.account("claude", key("claude"));
    for (const { accountId } of [claude, fallback]) await s.keyOf(accountId, "anthropic");
    await s.keyOf(codex.accountId, "openai");
    const changeAgents = await s.issueVm("one", "claude", "claude");

    for (const account of [claude, fallback]) {
      expect((await account.poll())[0]?.credential?.version).toBe(1);
      expect(await account.ask()).toMatchObject({ state: "ready" });
    }
    expect(await codex.poll()).toEqual([]);
    await expect(codex.ask()).rejects.toThrow(RunnerWorkFencedError);
    expect((await s.ask("one", codex.input))?.status).toBe(409);
    expect((await elsewhere.poll())[0]?.credential?.version).toBe(1);
    expect(await elsewhere.ask()).toMatchObject({ state: "ready" });

    await changeAgents("claude", "codex");
    expect((await codex.poll())[0]?.credential?.version).toBe(1);
    expect(await codex.ask()).toMatchObject({ state: "ready" });
  });

  test("a runner can't send a sign-in back", async () => {
    const s = await opened();
    const [one] = await s.account("codex", codexSignIn(NOW + HOUR));
    const before = await s.stored(one.accountId);
    for (const path of ["", "/current", "/refresh-result"])
      expect(
        await s.http(
          new Request(`https://runner/v1/agent-credentials${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              ...one.input,
              version: 2,
              leaseId: "lease",
              files: codexSignIn(NOW + 2 * HOUR),
            }),
          }),
          "one",
        ),
      ).toBeNull();
    expect(await s.stored(one.accountId)).toEqual(before);
  });

  test("only a runner with live work of an account gets its sign-in", async () => {
    const s = await opened();
    const [one, two] = await s.account("codex", codexSignIn(NOW + HOUR));
    const { accountId, input } = one;
    await expect(s.work.refreshCredential("two", input)).rejects.toThrow(RunnerWorkFencedError);
    expect((await two.ask()).state).toBe("ready");
    const commandId = "bound-run";
    await seedCommand(s.db, commandId, {
      runnerId: "one",
      runId: "run",
      kind: "run",
      generation: 1,
      expiresAt: NOW + 60_000,
    });
    const account = {
      workspaceId: "acme",
      agent: "codex",
      accountId,
      bindingId: one.bindingId,
      named: 1,
      recordedAt: NOW,
    } as const;
    await seed(
      s.db,
      (q) =>
        q.orm.insert(q.t.runnerCommandAccount).values({ ...account, commandId, runnerId: "one" }),
      (q) =>
        q.orm
          .insert(q.t.runnerCommandAccount)
          .values({ ...account, commandId: "helper", runnerId: "one" }),
      (q) =>
        q.orm.insert(q.t.runnerHelper).values({
          id: "helper",
          runnerId: "one",
          workspaceId: "acme",
          sessionId: "session",
          sessionGeneration: 1,
          runnerFence: 0,
          envelope: {},
          expiresAt: NOW + 60_000,
        }),
    );
    await s.db.transaction((q) =>
      assignRunnerWorkSteps(q, {
        runId: "run",
        runnerId: "one",
        workspaceId: "acme",
        generation: 1,
        runnerFence: 0,
        commandId,
        leaseUntil: NOW + 60_000,
      }),
    );
    const ask = (id: string) => s.work.refreshCredential("one", { accountId, commandId: id });
    expect((await ask(commandId)).state).toBe("ready");
    expect((await ask("helper")).state).toBe("ready");
    for (const denied of [
      { endedAt: NOW },
      { endedAt: null, lostAt: NOW },
      { lostAt: null, leaseUntil: NOW - 1 },
      { leaseUntil: NOW + 60_000, runnerFence: 1 },
    ]) {
      await seed(s.db, (q) => q.orm.update(q.t.runnerWork).set(denied));
      await expect(ask(commandId)).rejects.toThrow(RunnerWorkFencedError);
    }
    for (const denied of [
      { endedAt: NOW },
      { endedAt: null, result: {} },
      { result: null, expiresAt: NOW - 1 },
      { expiresAt: NOW + 60_000, runnerFence: 1 },
    ]) {
      await seed(s.db, (q) => q.orm.update(q.t.runnerHelper).set(denied));
      await expect(ask("helper")).rejects.toThrow(RunnerWorkFencedError);
    }
    await seed(s.db, (q) => q.orm.update(q.t.agentAccountBinding).set({ removedAt: NOW }));
    await expect(two.ask()).rejects.toThrow(RunnerWorkFencedError);
  });

  test("two VMs with one Codex account share a sign-in that only Paws renews", async () => {
    const s = await opened();
    const [one, two] = await s.account("codex", codexSignIn(NOW + HOUR));
    await s.auth.tick();
    const first = await Promise.all([one.ask(), two.ask()]);
    expect(first[0]).toEqual(first[1]);
    expect(first[0]).toMatchObject({ state: "ready", version: 1 });
    // Why: The access has more than ten minutes left, so there is nothing to renew.
    expect(await one.ask(1)).toEqual({ state: "wait" });
    expect(s.renewals()).toBe(0);

    s.advance(HOUR - 600_000);
    const next = await Promise.all([one.ask(1), two.ask(1)]);
    for (const reply of next)
      if (reply.state === "wait") expect(await one.ask(1)).toMatchObject({ state: "ready" });
    expect(s.renewals()).toBe(1);
    const renewed = await Promise.all([one.ask(1), two.ask(1)]);
    expect(renewed[0]).toEqual(renewed[1]);
    expect(renewed[0]).toMatchObject({ state: "ready", version: 2 });
    expect(s.renewals()).toBe(1);
    const stored = decode(JSON.parse((await s.stored(one.accountId)).blob!));
    expect(stored).toContain("refresh-secret-1");
    for (const reply of [...first, ...renewed]) {
      if (reply.state !== "ready") throw new Error("Expected a sign-in");
      const text = decode(reply.files as Files);
      expect(text).not.toContain("refresh-secret");
      expect(JSON.parse(text).tokens.refresh_token).toBe("");
    }
    expect((await one.poll())[0]?.credential?.version).toBe(2);
  });

  test("a command waits until Paws renewed an ended Codex sign-in", async () => {
    const s = await opened();
    const [one] = await s.account("codex", codexSignIn(NOW + HOUR));
    await s.auth.tick();
    s.advance(2 * HOUR);
    expect(await one.poll()).toEqual([]);
    await waitFor(async () => (await s.stored(one.accountId)).version === 2);
    expect((await one.poll())[0]?.credential?.version).toBe(2);
    expect(s.renewals()).toBe(1);

    s.advance(2 * HOUR);
    s.fake.failRefresh();
    const refused = await s.ask("one", one.input);
    expect(refused?.status).toBe(409);
    expect(await refused!.json()).toEqual({ error: SIGN_IN_REFUSED, code: "sign_in_refused" });
    s.fake.failRefresh(false);
    s.advance(60_000);
    expect(await one.ask()).toMatchObject({ state: "ready", version: 3 });
  });

  test("a turn waits while the provider can't renew an ended sign-in, and goes on by itself", async () => {
    const s = await opened();
    const [one] = await s.account("codex", codexSignIn(NOW + HOUR));
    await s.auth.tick();
    s.advance(2 * HOUR);
    s.fake.failRefresh(503);
    expect(await one.ask(1)).toEqual({ state: "wait" });
    expect(await one.poll()).toEqual([]);
    expect(await s.stored(one.accountId)).toMatchObject({ version: 1 });
    s.fake.failRefresh(false);
    s.advance(60_000);
    expect(await one.ask(1)).toMatchObject({ state: "ready", version: 2 });
    expect((await one.poll())[0]?.credential?.version).toBe(2);
  });

  test("an ended Claude browser sign-in pauses the account until it has a setup token", async () => {
    const s = await opened();
    const signIn = claudeSignIn(NOW + HOUR);
    const [one, two] = await s.account("claude", signIn);
    const { accountId, bindingId } = one;
    const visible = async () =>
      (await s.db.run((q) => agentAccountOverviewSteps(q, "acme", s.now(), "owner"))).find(
        (row) => row.id === accountId,
      )!.credential;
    const readiness = async () => {
      await seed(s.db, (q) => q.orm.update(q.t.runner).set({ lastSeenAt: s.now() }));
      return s.db.run((q) =>
        bindingReadinessSteps(q, { bindingId, now: s.now(), runnerCapacity: false }),
      );
    };
    const reply = await one.ask();
    if (reply.state !== "ready") throw new Error("Expected a sign-in");
    expect(reply.files as Files).toEqual(claudeSignIn(NOW + HOUR, null));
    expect(await one.ask(1)).toEqual({ state: "wait" });
    expect((await one.poll())[0]?.credential?.files as Files).toEqual(reply.files as Files);
    expect(await visible()).not.toBeNull();

    s.advance(HOUR);
    const refused = await s.ask("one", { ...one.input, afterVersion: 1 });
    expect(refused?.status).toBe(409);
    expect(await refused!.json()).toEqual({ error: SIGN_IN_REFUSED, code: "sign_in_refused" });
    await expect(two.ask()).rejects.toThrow();
    // Why: A sign-in check still goes out, and its result says that the account has no sign-in.
    expect((await one.poll()).map((sent) => sent.credential)).toEqual([undefined]);
    expect(await visible()).toBeNull();
    expect(await readiness()).toEqual({ ready: false, reason: "auth-required", until: null });
    expect(await s.stored(accountId)).toMatchObject({ version: 1, blob: JSON.stringify(signIn) });

    const setup = file(".claude/paws-oauth.json", {
      kind: "oauth_token",
      token: "sk-ant-oat01-test",
      createdAt: s.now(),
      expiresAt: s.now() + 365 * 24 * HOUR,
    });
    await s.store(accountId, 2, setup);
    expect(await visible()).not.toBeNull();
    expect((await readiness()).ready).toBe(true);
    expect(await one.ask()).toEqual({ state: "ready", version: 2, files: setup } as never);
    s.advance(24 * HOUR);
    expect((await one.poll())[0]?.credential).toEqual({ version: 2, files: setup } as never);
  });

  test("the key of the agent's own maker goes out as it is, and no other key goes out without a route", async () => {
    const s = await opened();
    for (const agent of ["claude", "codex"] as const) {
      const key = file(".paws/api-key.json", { kind: "api_key", agent, key: "fake" });
      const [one] = await s.account(agent, key);
      const { accountId } = one;
      await s.keyOf(accountId, agent === "claude" ? "anthropic" : "openai");
      expect(await one.ask()).toEqual({ state: "ready", version: 1, files: key } as never);
      expect((await one.poll())[0]?.credential?.version).toBe(1);
      await s.keyOf(accountId, "north");
      expect(await one.poll()).toEqual([]);
      await expect(one.ask()).rejects.toThrow(RunnerWorkFencedError);
    }
  });

  test("an unusable sign-in is logged once an hour and doesn't hold up another account", async () => {
    const s = await opened();
    const [unusable] = await s.account("codex", [
      { path: ".codex/auth.json", data: Buffer.from("broken").toString("base64") },
    ]);
    const [usable] = await s.account("codex", codexSignIn(NOW + 3 * HOUR));
    const lines: string[] = [];
    const restore = setJournalSink((line) => lines.push(line));
    try {
      for (const pause of [0, HOUR / 2, HOUR / 2]) {
        s.advance(pause);
        expect((await unusable.poll()).map((sent) => sent.credential)).toEqual([undefined]);
        expect((await usable.poll())[0]?.credential?.version).toBe(1);
      }
    } finally {
      restore();
    }
    const logged = lines.filter((line) => line.includes("without the sign-in"));
    expect(logged).toHaveLength(2);
    expect(logged[0]).toContain(unusable.accountId);
  });

  test.skipIf(!existsSync("/dev/shm") || !onTmpfs("/dev/shm"))(
    "a model check of Claude runs with the sign-in that Paws sent",
    async () => {
      const s = await opened();
      const setup = file(".claude/paws-oauth.json", { kind: "oauth_token", token: "fake" });
      const [one] = await s.account("claude", setup);
      const account = { accountId: one.accountId, bindingId: one.bindingId };
      await seed(s.db, (q) => q.orm.delete(q.t.runnerCommandAccount));
      await seed(s.db, (q) => q.orm.delete(q.t.runnerCommand));
      const home = mkdtempSync("/dev/shm/paws-claude-probe-");
      dirs.push(home);
      await s.db.transaction((q) =>
        recordRunnerAccountCapabilitySteps(
          q,
          "one",
          { protocol: RUNNER_MEMORY_ACCOUNT_PROTOCOL, bindings: [] },
          NOW,
        ),
      );
      const { work } = s;
      const models = createRunnerModels({ store: s.db, work, now: s.now });
      await models.refresh();
      const [probe] = await work.commands("one");
      const command = RunnerCommandSchema.parse(probe!.payload);
      expect(command).toMatchObject({ type: "probe", account });
      const files = probe!.credential!.files as RunnerAgentCredentialFiles;
      runnerAgentCredentials(home, true).write(account, "claude", files);
      const written = join(runnerAccountHome(home, account), setup[0]!.path);
      expect(readFileSync(written, "base64")).toBe(setup[0]!.data);
      await createRunnerHealth({ store: s.db, work, now: s.now }).submit("one", {
        executionId: "01J0000000000000000000EXE1",
        commandId: command.id,
        account,
        role: "implementer",
        stopReason: "end_turn",
        timedOut: false,
        cancelled: false,
        authRequired: false,
        agentExited: true,
        models: [{ id: "sonnet", name: "Sonnet" }],
      });
      await models.refresh();
      expect(
        await s.db.run((q) =>
          resolveRunnerAccountSteps(q, { id: "one" }, "acme", {
            agent: "claude",
            provider: undefined,
            model: "sonnet",
            at: NOW,
            purpose: "work",
          }),
        ),
      ).toMatchObject({ account });
    },
  );
});
