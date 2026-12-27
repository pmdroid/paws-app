import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentCredentialAuth,
  readAgentCredentialSteps,
  writeAgentCredentialSteps,
} from "../src/credentials";
import {
  agentAccountRouteSteps,
  createAgentAccountSteps,
  putWorkspaceUser,
  writeAgentAuthSteps,
  assignRunnerWorkSteps,
  bindAgentAccountSteps,
  removeAgentBindingSteps,
  agentAccountOverviewSteps,
  bindingAccountHealthSteps,
  nextRoutineHealthCommandSteps,
  recordRunnerAccountCapabilitySteps,
} from "../src/db";
import { setJournalSink } from "../src/journal";
import { createRunnerKey, initializeRunnerAuthority } from "../src/runner-identity";
import { onTmpfs, runnerAgentCredentials, runnerAccountHome } from "../src/runner-execution";
import { createRunnerHealth } from "../src/runner-health";
import { createRunnerModels } from "../src/runner-models";
import { bindingReadinessSteps, resolveRunnerAccountSteps } from "../src/runner-placement";
import {
  agentCredentialContext,
  openForRunner,
  RUNNER_MEMORY_ACCOUNT_PROTOCOL,
  RUNNER_CREDENTIAL_REFRESH_MS,
  rotatingRunnerCredential,
  RunnerCommandSchema,
  RunnerWorkFencedError,
  RunnerAgentCredentialFilesSchema,
  signRunnerCommand,
  type RunnerCommand,
} from "../src/runner-protocol";
import { createRunnerWork, createRunnerWorkHttp } from "../src/runner-work";
import {
  CURRENT_RUNNER_RELEASE,
  describePglite,
  seed,
  withoutForeignKeys,
  type PgliteTestDb,
} from "./pglite-fixtures";
import { ownAgents } from "./plugin-sources";
import { seedRunner, seedCommand } from "./runner-rows";

const NOW = 1_800_000_000_000;
const open: PgliteTestDb[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const handle of open.splice(0)) await handle.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const files = [{ path: ".codex/auth.json", data: Buffer.from('{"token":"a"}').toString("base64") }];

describePglite((connect) => {
  test("a paused account does not block other routine checks or override a running one", async () => {
    const handle = await connect();
    open.push(handle);
    const { db } = handle;
    await withoutForeignKeys(db);
    await seedRunner(db, "runner", { lastSeenAt: NOW });
    for (const id of ["paused", "healthy"]) {
      await seedCommand(db, id, { runnerId: "runner", runId: id, kind: "login_check" });
      await seed(db, (q) =>
        q.orm.insert(q.t.runnerCommandAccount).values({
          commandId: id,
          runnerId: "runner",
          workspaceId: "acme",
          agent: "codex",
          accountId: id,
          bindingId: id,
          named: 1,
          recordedAt: NOW,
        }),
      );
    }
    const next = () => db.run((q) => nextRoutineHealthCommandSteps(q, "runner", NOW));
    const ordinal = await next();
    expect(ordinal).not.toBeNull();
    await seed(db, (q) =>
      q.orm.insert(q.t.agentAccountCredential).values({
        accountId: "paused",
        agent: "codex",
        ciphertext: "test",
        version: 1,
        updatedAt: NOW,
        refreshLease: {
          id: "lease",
          runnerId: "runner",
          commandId: "other",
          version: 1,
          expiresAt: NOW - 1,
        },
      }),
    );
    const healthy = await db.run((q) =>
      q.one(
        q.orm
          .select({ ordinal: q.t.runnerCommand.ordinal })
          .from(q.t.runnerCommand)
          .where(eq(q.t.runnerCommand.id, "healthy")),
      ),
    );
    expect(await next()).toBe(healthy!.ordinal);
    await seed(db, (q) =>
      q.orm
        .update(q.t.runnerCommand)
        .set({ acknowledgedAt: NOW })
        .where(eq(q.t.runnerCommand.id, "paused")),
    );
    expect(await next()).toBeNull();
  });

  test("stored sign-ins are sealed to the runner and rotating sign-ins are leased", async () => {
    const handle = await connect();
    open.push(handle);
    const { db } = handle;
    await withoutForeignKeys(db);
    await putWorkspaceUser(db, {
      id: "owner",
      linearUserId: "owner",
      name: "Owner",
      email: "owner@example.invalid",
    });
    const root = mkdtempSync(join(tmpdir(), "paws-credential-handoff-"));
    dirs.push(root);
    const authority = await initializeRunnerAuthority(join(root, "issuer"));
    const key = await createRunnerKey(root);
    const issued = await authority.issue(key.csr);
    for (const workspace of ["acme", "beta"])
      await seed(db, (q) =>
        q.orm.insert(q.t.workspace).values({
          id: workspace,
          linearOrganizationId: workspace,
          name: workspace,
          createdAt: 0,
        }),
      );
    await seed(db, (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: "acme",
        userId: "owner",
        role: "admin",
        source: "manual",
        active: 1,
        checkedAt: 0,
      }),
    );
    for (const runnerId of ["old", "new"]) {
      await seedRunner(db, runnerId, { lastSeenAt: NOW });
      await seed(db, (q) =>
        q.orm.insert(q.t.runnerCertificate).values({
          fingerprint: `${runnerId}-${issued.fingerprint}`,
          serial: `${runnerId}-${issued.serial}`,
          runnerId,
          pem: issued.pem,
          notBefore: 0,
          notAfter: NOW * 2,
          acceptedUntil: NOW * 2,
        }),
      );
    }
    const account = (
      workspaceId: string,
      label: string,
      agent: "claude" | "codex" | "grok" = "codex",
    ) =>
      db.transaction((q) =>
        createAgentAccountSteps(q, {
          ownerUserId: "owner",
          workspaceId,
          agent,
          label,
          now: NOW,
        }),
      );
    const stored = (await account("acme", "Stored")).id;
    const fresh = (await account("acme", "Fresh")).id;
    const foreign = (await account("beta", "Foreign")).id;
    const secretsDir = join(root, "secrets");
    await db.transaction((q) =>
      writeAgentCredentialSteps(q, secretsDir, {
        accountId: stored,
        runnerId: "old",
        version: 1,
        blob: JSON.stringify(files),
        now: NOW,
      }),
    );
    const signing = generateKeyPairSync("ed25519");
    let refreshClock = NOW;
    const createWork = () =>
      createRunnerWork({
        store: db,
        keyId: "coordinator",
        privateKey: signing.privateKey,
        eventKey: randomBytes(32),
        secretsDir,
        agents: ownAgents(),
        now: () => refreshClock,
      });
    const work = createWork();
    const envelope = (
      runnerId: string,
      type: "login_check",
      id: string,
      agent: "codex" | "claude" = "codex",
      accountId = stored,
    ) =>
      signRunnerCommand({
        keyId: "coordinator",
        privateKey: signing.privateKey,
        command: {
          id,
          type,
          runnerId,
          workspaceId: "acme",
          issuedAt: NOW,
          expiresAt: NOW + 60_000,
          agent,
          account: { accountId, bindingId: "binding" },
        } as RunnerCommand,
      });

    const [check] = await work.attachCredentials("new", [envelope("new", "login_check", "check")]);
    expect(check!.credential?.version).toBe(1);
    const blob = openForRunner(
      readFileSync(key.keyPath, "utf8"),
      check!.credential!.sealed!,
      agentCredentialContext("check", stored, 1),
    );
    expect(JSON.parse(blob)).toEqual(files);
    expect(() =>
      openForRunner(
        readFileSync(key.keyPath, "utf8"),
        check!.credential!.sealed!,
        agentCredentialContext("other", stored, 1),
      ),
    ).toThrow();

    await seed(db, (q) =>
      q.orm.update(q.t.runner).set({ isolation: "issue_vm" }).where(eq(q.t.runner.id, "new")),
    );
    expect(await work.attachCredentials("new", [envelope("new", "login_check", "disk")])).toEqual(
      [],
    );
    await seed(db, (q) =>
      q.orm.insert(q.t.runnerAccountCapability).values({
        runnerId: "new",
        protocol: RUNNER_MEMORY_ACCOUNT_PROTOCOL,
        bindings: [],
        reportedAt: NOW,
      }),
    );
    const requestedRoute = {
      agent: "codex",
      method: "openrouter",
      model: "vendor/one:free",
      accountId: stored,
      revision: 1,
    } as const;
    const routed = signRunnerCommand({
      keyId: "coordinator",
      privateKey: signing.privateKey,
      command: {
        id: "routed",
        type: "run",
        runnerId: "new",
        workspaceId: "acme",
        issuedAt: NOW,
        expiresAt: NOW + 60_000,
        itemId: "item",
        runId: "run",
        generation: 1,
        prompt: "implement",
        account: { accountId: stored, bindingId: "binding", route: requestedRoute },
        repository: { id: "acme/repo", baseSha: "a".repeat(40) },
        profile: { agent: requestedRoute.agent, model: requestedRoute.model },
      },
    });
    expect((await work.attachCredentials("new", [routed])).length).toBe(0);
    const [memory] = await work.attachCredentials("new", [envelope("new", "login_check", "mem")]);
    expect(memory!.credential?.version).toBe(1);
    const credential = (path: string, body: object) => [
      { path, data: Buffer.from(JSON.stringify(body)).toString("base64") },
    ];
    const bind = (accountId: string, runnerId = "new") =>
      db.transaction((q) =>
        bindAgentAccountSteps(q, {
          userId: "owner",
          workspaceId: "acme",
          accountId,
          runnerId,
          now: NOW,
        }),
      );
    await expect(
      work.storeCredential("new", { accountId: stored, version: 2, files }),
    ).rejects.toThrow();
    const uploads = [await bind(stored), await bind(stored, "old"), await bind(fresh)];
    const changeOwner = (ownerUserId: string) =>
      seed(db, (q) =>
        q.orm.update(q.t.agentAccount).set({ ownerUserId }).where(eq(q.t.agentAccount.id, stored)),
      );
    await changeOwner("other-member");
    await expect(
      work.storeCredential("new", { accountId: stored, version: 2, files }),
    ).rejects.toThrow(RunnerWorkFencedError);
    expect((await db.run((q) => readAgentCredentialSteps(q, secretsDir, stored)))?.version).toBe(1);
    await changeOwner("owner");
    await expect(
      work.storeCredential("new", {
        accountId: fresh,
        version: 1,
        files: credential(".paws/api-key.json", { kind: "api_key", agent: "codex", key: "fake" }),
      }),
    ).rejects.toThrow();
    for (const invalid of [
      [...files, ...files],
      [{ ...files[0]!, path: ".claude/.credentials.json" }],
    ])
      await expect(
        work.storeCredential("new", { accountId: stored, version: 2, files: invalid }),
      ).rejects.toThrow();

    expect(await work.storeCredential("new", { accountId: stored, version: 2, files })).toBe(
      "written",
    );
    const storedRoute = await db.run((q) => agentAccountRouteSteps(q, stored));
    expect(storedRoute?.method).toBe("device");
    expect(await work.storeCredential("new", { accountId: stored, version: 2, files })).toBe(
      "written",
    );
    expect(await db.run((q) => agentAccountRouteSteps(q, stored))).toEqual(storedRoute);
    expect(await work.storeCredential("old", { accountId: stored, version: 2, files })).toBe(
      "stale_version",
    );
    expect(await work.storeCredential("new", { accountId: fresh, version: 1, files })).toBe(
      "written",
    );
    const created = await db.run((q) => readAgentCredentialSteps(q, secretsDir, fresh));
    expect(created).toMatchObject({ version: 1, runnerId: "new", agent: "codex" });
    expect(JSON.parse(created!.blob!)).toEqual(files);
    expect((await db.run((q) => readAgentCredentialSteps(q, secretsDir, stored)))?.version).toBe(2);
    await expect(
      work.storeCredential("new", { accountId: foreign, version: 1, files }),
    ).rejects.toThrow();
    await db.transaction((q) =>
      writeAgentAuthSteps(q, stored, JSON.stringify({ state: "signed-in" })),
    );
    const http = createRunnerWorkHttp(work);
    const upload = (accountId: string, version = 3, signIn = files) =>
      new Request("https://runner/v1/agent-credentials", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId, version, files: signIn }),
      });
    expect((await http(upload(stored), "new"))?.status).toBe(409);
    for (const { id } of uploads)
      await db.transaction((q) =>
        removeAgentBindingSteps(q, { workspaceId: "acme", bindingId: id, now: NOW }),
      );
    const claude = await db.transaction((q) =>
      createAgentAccountSteps(q, {
        ownerUserId: "owner",
        workspaceId: "acme",
        agent: "claude",
        label: "Claude",
        now: NOW,
      }),
    );
    const claudeBinding = { accountId: claude.id, bindingId: (await bind(claude.id)).id };
    expect((await http(upload(claude.id, 1), "new"))?.status).toBe(409);
    const claudeFiles = [{ path: ".claude/.credentials.json", data: "e30=" }];
    expect((await http(upload(claude.id, 1, claudeFiles), "new"))?.status).toBe(200);
    const centralFiles = [
      {
        path: ".codex/auth.json",
        data: Buffer.from(
          JSON.stringify({
            auth_mode: "chatgpt",
            tokens: { access_token: "access", refresh_token: "refresh" },
          }),
        ).toString("base64"),
      },
    ];
    await db.transaction((q) =>
      writeAgentCredentialSteps(q, secretsDir, {
        accountId: stored,
        runnerId: null,
        version: 3,
        blob: JSON.stringify(centralFiles),
        now: NOW,
      }),
    );
    const [central] = await work.attachCredentials("new", [
      envelope("new", "login_check", "central"),
    ]);
    const decoded = JSON.parse(
      openForRunner(
        readFileSync(key.keyPath, "utf8"),
        central!.credential!.sealed!,
        agentCredentialContext("central", stored, 3),
      ),
    );
    expect(JSON.parse(Buffer.from(decoded[0].data, "base64").toString()).tokens.refresh_token).toBe(
      "",
    );
    await expect(work.currentCredential("new", stored)).rejects.toThrow();
    await db.transaction((q) =>
      writeAgentAuthSteps(q, fresh, JSON.stringify({ state: "signed-in" })),
    );
    await db.transaction((q) =>
      writeAgentCredentialSteps(q, secretsDir, {
        accountId: claude.id,
        runnerId: "old",
        version: 2,
        blob: JSON.stringify(claudeFiles),
        now: NOW,
      }),
    );
    let clock = NOW;
    const lines: string[] = [];
    const restore = setJournalSink((line) => lines.push(line));
    const polling = createRunnerWork({
      store: db,
      keyId: "coordinator",
      privateKey: signing.privateKey,
      eventKey: randomBytes(32),
      secretsDir,
      agents: ownAgents(),
      now: () => clock,
    });
    const poll = () =>
      polling.attachCredentials("new", [
        envelope("new", "login_check", "unsealable", "codex", fresh),
        envelope("new", "login_check", "central"),
      ]);
    try {
      for (const at of [NOW, NOW + 30 * 60_000, NOW + 60 * 60_000]) {
        clock = at;
        const [unsealable, sealed] = await poll();
        expect(unsealable!.credential).toBeUndefined();
        expect(sealed!.credential?.version).toBe(3);
      }
    } finally {
      restore();
    }
    const unsealableLines = lines.filter((line) => line.includes(fresh));
    expect(unsealableLines).toHaveLength(2);
    expect(unsealableLines[0]).toContain("without the sign-in");
    if (existsSync("/dev/shm") && onTmpfs("/dev/shm")) {
      const home = mkdtempSync("/dev/shm/paws-claude-probe-");
      dirs.push(home);
      const fit = () =>
        db.run((q) =>
          resolveRunnerAccountSteps(q, { id: "new" }, "acme", {
            agent: "claude",
            model: "sonnet",
            at: NOW,
            purpose: "work",
          }),
        );
      await db.transaction((q) =>
        recordRunnerAccountCapabilitySteps(
          q,
          "new",
          { protocol: RUNNER_MEMORY_ACCOUNT_PROTOCOL, bindings: [] },
          NOW,
        ),
      );
      const models = createRunnerModels({ store: db, work, now: () => NOW });
      await models.refresh();
      const [probe] = await work.commands("new");
      const command = RunnerCommandSchema.parse(
        JSON.parse(Buffer.from(probe!.payload, "base64url").toString("utf8")),
      );
      expect(command).toMatchObject({ type: "probe", account: claudeBinding });
      await db.transaction((q) =>
        writeAgentAuthSteps(q, claude.id, JSON.stringify({ state: "signed-in" })),
      );
      const [redelivery] = await work.commands("new");
      const claudeBlob = openForRunner(
        readFileSync(key.keyPath, "utf8"),
        redelivery!.credential!.sealed!,
        agentCredentialContext(command.id, claude.id, redelivery!.credential!.version),
      );
      runnerAgentCredentials(home, undefined, true).write(
        claudeBinding,
        "claude",
        RunnerAgentCredentialFilesSchema.parse(JSON.parse(claudeBlob)),
      );
      expect(
        readFileSync(
          join(runnerAccountHome(home, claudeBinding), ".claude/.credentials.json"),
          "utf8",
        ),
      ).toBe("{}");
      await createRunnerHealth({ store: db, work, now: () => NOW }).submit("new", {
        executionId: "01J0000000000000000000EXE1",
        commandId: command.id,
        account: claudeBinding,
        role: "implementer",
        stopReason: "end_turn",
        timedOut: false,
        cancelled: false,
        authRequired: false,
        agentExited: true,
        models: [{ id: "sonnet", name: "Sonnet" }],
      });
      await models.refresh();
      expect(await fit()).toMatchObject({ account: claudeBinding });
    }
    const binding = await bind(stored);
    await seedCommand(db, "bound-run", {
      runnerId: "new",
      runId: "run",
      kind: "run",
      generation: 1,
      expiresAt: NOW + 60_000,
    });
    await seed(db, (q) =>
      q.orm.insert(q.t.runnerCommandAccount).values({
        commandId: "bound-run",
        runnerId: "new",
        workspaceId: "acme",
        agent: "codex",
        accountId: stored,
        bindingId: binding.id,
        named: 1,
        recordedAt: NOW,
      }),
    );
    await db.transaction((q) =>
      assignRunnerWorkSteps(q, {
        runId: "run",
        runnerId: "new",
        workspaceId: "acme",
        generation: 1,
        runnerFence: 0,
        commandId: "bound-run",
        leaseUntil: NOW + 60_000,
      }),
    );
    expect(
      (
        await http(
          new Request("https://runner/v1/agent-credentials/current", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ accountId: stored }),
          }),
          "new",
        )
      )?.status,
    ).toBe(200);
    const current = await work.currentCredential("new", stored);
    expect(
      JSON.parse(
        openForRunner(
          readFileSync(key.keyPath, "utf8"),
          current.sealed,
          agentCredentialContext("current", stored, 3),
        ),
      ),
    ).toEqual(decoded);
    await expect(work.currentCredential("old", stored)).rejects.toThrow();
    expect((await db.run((q) => readAgentCredentialSteps(q, secretsDir, stored)))?.version).toBe(3);
    await seed(db, (q) => q.orm.update(q.t.agentAccountBinding).set({ removedAt: NOW }));
    await expect(
      work.storeCredential("new", { accountId: claude.id, version: 3, files: claudeFiles }),
    ).rejects.toThrow();
    await expect(work.currentCredential("new", stored)).rejects.toThrow();
    await seed(db, (q) =>
      q.orm
        .update(q.t.agentAccountBinding)
        .set({ removedAt: null })
        .where(eq(q.t.agentAccountBinding.id, binding.id)),
    );
    await seed(db, (q) => q.orm.update(q.t.runnerWork).set({ endedAt: NOW }));
    await expect(work.currentCredential("new", stored)).rejects.toThrow();
    await seed(db, (q) => q.orm.update(q.t.runnerWork).set({ endedAt: null, lostAt: NOW }));
    await expect(work.currentCredential("new", stored)).rejects.toThrow();
    await seed(db, (q) => q.orm.update(q.t.runnerWork).set({ lostAt: null, leaseUntil: NOW - 1 }));
    await expect(work.currentCredential("new", stored)).rejects.toThrow();
    await seed(db, (q) =>
      q.orm.update(q.t.runnerWork).set({ leaseUntil: NOW + 60_000, runnerFence: 1 }),
    );
    await expect(work.currentCredential("new", stored)).rejects.toThrow();
    await seed(db, (q) =>
      q.orm.insert(q.t.runnerHelper).values({
        id: "helper",
        runnerId: "new",
        workspaceId: "acme",
        sessionId: "session",
        sessionGeneration: 1,
        runnerFence: 0,
        envelope: {},
        expiresAt: NOW + 60_000,
      }),
    );
    await seed(db, (q) =>
      q.orm.insert(q.t.runnerCommandAccount).values({
        commandId: "helper",
        runnerId: "new",
        workspaceId: "acme",
        accountId: stored,
        bindingId: binding.id,
        agent: "codex",
        named: 1,
        recordedAt: NOW,
      }),
    );
    expect((await work.currentCredential("new", stored)).version).toBe(3);
    await expect(work.currentCredential("old", stored)).rejects.toThrow();
    for (const denied of [
      { endedAt: NOW },
      { endedAt: null, result: {} },
      { result: null, expiresAt: NOW - 1 },
      { expiresAt: NOW + 60_000, runnerFence: 1 },
    ]) {
      await seed(db, (q) => q.orm.update(q.t.runnerHelper).set(denied));
      await expect(work.currentCredential("new", stored)).rejects.toThrow();
    }

    await seed(db, (q) => q.orm.update(q.t.runner).set({ isolation: "none" }));
    const bound = async (
      agent: "claude" | "codex" | "grok",
      label: string,
      signIn: typeof files,
    ) => {
      const accountId = (await account("acme", label, agent)).id;
      await db.transaction((q) =>
        writeAgentCredentialSteps(q, secretsDir, {
          accountId,
          runnerId: null,
          version: 1,
          now: NOW,
          blob: JSON.stringify(signIn),
          auth: agentCredentialAuth(signIn),
        }),
      );
      return Promise.all(
        ["old", "new"].map(async (runnerId) => {
          const { id: bindingId } = await bind(accountId, runnerId);
          const commandId = `${runnerId}-${accountId}`;
          await seedCommand(db, commandId, { runnerId, runId: commandId, kind: "login_check" });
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
          return { runnerId, bindingId, input: { accountId, commandId } };
        }),
      );
    };
    for (const agent of ["claude", "codex"] as const) {
      const signIn = (iat: number, exp: number, account_id = "device-one") =>
        agent === "claude"
          ? credential(".claude/.credentials.json", {
              claudeAiOauth: { accessToken: String(iat), refreshToken: "fake", expiresAt: exp },
            })
          : credential(".codex/auth.json", {
              tokens: {
                account_id,
                access_token: `e30.${Buffer.from(JSON.stringify({ iat: iat / 1000, exp: exp / 1000 })).toString("base64url")}.test`,
                refresh_token: "fake",
              },
            });
      const old = signIn(NOW - 7200_000, NOW - 3600_000);
      const ready = signIn(NOW, NOW + 3600_000);
      const runners = await bound(agent, `rotating-${agent}`, old);
      const delivery = envelope(
        "new",
        "login_check",
        runners[1]!.input.commandId,
        agent,
        runners[1]!.input.accountId,
      );
      await seed(db, (q) =>
        q.orm
          .insert(q.t.runnerHostStatus)
          .values({ runnerId: "new", runnerVersion: "0.1.132", reportedAt: NOW })
          .onConflictDoUpdate({
            target: q.t.runnerHostStatus.runnerId,
            set: { runnerVersion: "0.1.132" },
          }),
      );
      expect(await work.attachCredentials("new", [delivery])).toEqual([]);
      await seed(db, (q) =>
        q.orm
          .update(q.t.runnerHostStatus)
          .set({ runnerVersion: CURRENT_RUNNER_RELEASE })
          .where(eq(q.t.runnerHostStatus.runnerId, "new")),
      );
      expect((await work.attachCredentials("new", [delivery]))[0]?.credential?.version).toBe(1);
      const request = ({ runnerId, input }: (typeof runners)[number]) =>
        work.refreshCredential(runnerId, input);
      const replies = await Promise.all(runners.map(request));
      const holder = replies.findIndex((reply) => reply.state === "refresh");
      const lease = replies[holder];
      if (lease?.state !== "refresh") throw new Error("Missing lease");
      const winner = runners[holder]!;
      const waiter = runners[1 - holder]!;
      expect(replies[1 - holder]).toEqual({ state: "wait" });
      const unseal = (input: typeof winner.input, reply: { version: number; sealed: string }) =>
        JSON.parse(
          openForRunner(
            readFileSync(key.keyPath, "utf8"),
            reply.sealed,
            agentCredentialContext(input.commandId, input.accountId, reply.version),
          ),
        );
      const publish = (runner: typeof winner, leaseId: string, renewed = ready) =>
        work.finishCredentialRefresh(runner.runnerId, {
          ...runner.input,
          leaseId,
          files: renewed,
        });
      if (agent === "codex") {
        for (const invalid of [
          signIn(NOW, NOW + 3600_000, "different-device"),
          [...ready, ...ready],
          [...ready, { ...ready[0]!, path: ".claude/.credentials.json" }],
        ])
          await expect(publish(winner, lease.leaseId, invalid)).rejects.toThrow();
      }
      expect(await publish(winner, lease.leaseId)).toBe("written");
      await expect(publish(winner, lease.leaseId)).rejects.toThrow();
      expect(
        (
          await work.refreshCredential(winner.runnerId, {
            ...winner.input,
            afterVersion: lease.version,
          })
        ).state,
      ).toBe("ready");
      const refreshed = await request(waiter);
      if (refreshed.state !== "ready") throw new Error("Missing refreshed access");
      expect(unseal(waiter.input, refreshed)).toEqual(
        rotatingRunnerCredential(ready)!.accessFiles(),
      );
      expect((await work.attachCredentials("new", [delivery]))[0]?.credential?.version).toBe(
        refreshed.version,
      );
      if (agent === "claude") {
        const [lost, next] = await bound(agent, "abandoned", old);
        const abandoned = await request(lost!);
        if (abandoned.state !== "refresh") throw new Error("Missing abandoned lease");
        expect(await request(next!)).toEqual({ state: "wait" });
        expect((await request(waiter)).state).toBe("ready");
        const { accountId, commandId } = next!.input;
        const health = () =>
          db.run((q) => bindingAccountHealthSteps(q, next!.bindingId, null, refreshClock));
        const visible = async () =>
          (await db.run((q) => agentAccountOverviewSteps(q, "acme", refreshClock, "owner"))).find(
            (row) => row.id === accountId,
          )!.credential;
        expect(await health()).toEqual([]);
        expect(await visible()).not.toBeNull();
        const abandonedDelivery = envelope("new", "login_check", commandId, agent, accountId);
        expect(await work.attachCredentials("new", [abandonedDelivery])).toEqual([]);
        await seed(db, (q) =>
          q.orm
            .update(q.t.runnerCommand)
            .set({ expiresAt: refreshClock })
            .where(eq(q.t.runnerCommand.id, lost!.input.commandId)),
        );
        await expect(publish(lost!, abandoned.leaseId)).rejects.toThrow();
        refreshClock += RUNNER_CREDENTIAL_REFRESH_MS;
        const restarted = createWork();
        await expect(restarted.refreshCredential("new", next!.input)).rejects.toThrow(
          "Sign-in renewal was not confirmed",
        );
        await expect(request(next!)).rejects.toThrow("Sign-in renewal was not confirmed");
        expect(await health()).toMatchObject([
          { state: "auth_required", scope: "account", nextCheckAt: null },
        ]);
        expect(await visible()).toBeNull();
        const result = await http(
          new Request("https://runner/v1/agent-credentials/refresh", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ...next!.input, afterVersion: abandoned.version }),
          }),
          "new",
        );
        expect(result?.status).toBe(409);
        expect(await result!.json()).toEqual({ error: "Runner work is fenced.", code: "fenced" });
        await seed(db, (q) =>
          q.orm
            .update(q.t.runner)
            .set({ lastSeenAt: refreshClock })
            .where(eq(q.t.runner.id, "new")),
        );
        const readiness = (purpose: "work" | "prepare" = "work") =>
          db.run((q) =>
            bindingReadinessSteps(q, {
              purpose,
              bindingId: next!.bindingId,
              now: refreshClock,
              runnerCapacity: false,
            }),
          );
        expect(await readiness()).toEqual({ ready: false, reason: "auth-required", until: null });
        expect(await readiness("prepare")).toMatchObject({ ready: false, reason: "auth-required" });
        expect(await restarted.attachCredentials("new", [abandonedDelivery])).toEqual([]);
        expect(
          await restarted.storeCredential("new", { accountId, version: 2, files: ready }),
        ).toBe("stale_version");
        const paused = await db.run((q) => readAgentCredentialSteps(q, secretsDir, accountId));
        expect(paused?.version).toBe(1);
        expect(paused?.blob === JSON.stringify(old)).toBe(true);
        expect(paused?.refreshLease?.id).toBe(abandoned.leaseId);
        const expiredReplacement = signIn(NOW - 3600_000, NOW - 1000);
        expect(
          await db.transaction((q) =>
            writeAgentCredentialSteps(q, secretsDir, {
              accountId,
              runnerId: null,
              version: 2,
              blob: JSON.stringify(expiredReplacement),
              now: refreshClock,
              replaced: true,
            }),
          ),
        ).toBe("written");
        expect(await health()).toEqual([]);
        expect(await visible()).not.toBeNull();
        expect((await readiness()).ready).toBe(true);
        const replacement = await request(next!);
        if (replacement.state !== "refresh")
          throw new Error("The replacement sign-in could not renew");
        expect(await publish(next!, replacement.leaseId)).toBe("written");
        await expect(publish(lost!, abandoned.leaseId)).rejects.toThrow();
        expect(
          await work.storeCredential(lost!.runnerId, {
            accountId: lost!.input.accountId,
            version: 4,
            files: old,
          }),
        ).toBe("stale_version");
        const replaced = await request(next!);
        expect(replaced.state).toBe("ready");
        if (replaced.state === "ready") expect(replaced.version).toBe(3);
      }
      const [pending] = await bound(agent, "changed-" + agent, old);
      const pendingLease = await request(pending!);
      if (pendingLease.state !== "refresh") throw new Error("Missing pending lease");
      const newer = signIn(NOW + 70000, NOW + 7200000);
      const { accountId } = pending!.input;
      expect(
        await db.transaction((q) =>
          writeAgentCredentialSteps(q, secretsDir, {
            accountId,
            runnerId: null,
            version: 2,
            blob: JSON.stringify(newer),
            now: refreshClock,
            replaced: true,
          }),
        ),
      ).toBe("written");
      await expect(publish(pending!, pendingLease.leaseId)).rejects.toThrow();
      const confirmed = await request(pending!);
      if (confirmed.state !== "ready") throw new Error("Owner sign-in did not win");
      expect(unseal(pending!.input, confirmed)).toEqual(
        rotatingRunnerCredential(newer)!.accessFiles(),
      );
    }
    for (const agent of ["claude", "codex", "grok"] as const) {
      const apiKeyFile = credential(".paws/api-key.json", { kind: "api_key", agent, key: "fake" });
      const [runner] = await bound(agent, `key-${agent}`, apiKeyFile);
      expect((await work.refreshCredential(runner!.runnerId, runner!.input)).state).toBe("ready");
      if (agent === "grok") continue;
      const { accountId, commandId } = runner!.input;
      const returned = agent === "claude" ? claudeFiles : files;
      for (const attempted of [apiKeyFile, returned]) {
        await expect(
          work.storeCredential("old", { accountId, version: 2, files: attempted }),
        ).rejects.toThrow();
      }
      const route = () => db.run((q) => agentAccountRouteSteps(q, accountId));
      const delivery = envelope("old", "login_check", commandId, agent, accountId);
      expect((await work.attachCredentials("old", [delivery]))[0]?.credential?.version).toBe(1);
      expect(
        await db.transaction((q) =>
          writeAgentCredentialSteps(q, secretsDir, {
            accountId,
            runnerId: null,
            version: 2,
            now: NOW,
            blob: JSON.stringify(apiKeyFile),
            auth: "api_key",
            signInMethod: "openrouter",
            modelPin: "vendor/test:free",
          }),
        ),
      ).toBe("written");
      const before = await route();
      expect(before).toMatchObject({ method: "openrouter", model: "vendor/test:free" });
      const restarted = createWork();
      expect(await restarted.attachCredentials("old", [delivery])).toEqual([]);
      await expect(restarted.refreshCredential("old", runner!.input)).rejects.toThrow();
      for (const attempted of [apiKeyFile, returned]) {
        await expect(
          restarted.storeCredential("old", { accountId, version: 3, files: attempted }),
        ).rejects.toThrow();
      }
      expect(await route()).toEqual(before);
      expect(
        (await db.run((q) => readAgentCredentialSteps(q, secretsDir, accountId)))?.version,
      ).toBe(2);
    }
    const setup = credential(".claude/paws-oauth.json", { token: "sk-ant-oat01-test" });
    const [runner] = await bound("claude", "setup", setup);
    expect((await work.refreshCredential(runner!.runnerId, runner!.input)).state).toBe("ready");
  }, 30_000);
});
