import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAgentCredentialSteps, writeAgentCredentialSteps } from "../src/credentials";
import { createRunnerKey, initializeRunnerAuthority } from "../src/runner-identity";
import {
  agentCredentialContext,
  openForRunner,
  rotatingRunnerCredential,
  RUNNER_CREDENTIAL_REFRESH_MS,
  RunnerCredentialRefreshReplySchema,
  type RunnerAgentCredentialFiles,
  type RunnerCodingAgent,
} from "../src/runner-protocol";
import { createRunnerWork, createRunnerWorkHttp } from "../src/runner-work";
import { seed, withoutForeignKeys, type PgliteTestDb } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { seedCommand, seedRunner, seedWork } from "./runner-rows";

const at = 1_800_000_000_000;
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64");

function signIn(agent: "claude" | "codex", issued: number, expires: number, label: string) {
  return agent === "claude"
    ? [
        {
          path: ".claude/.credentials.json",
          data: encode({
            claudeAiOauth: {
              accessToken: label,
              refreshToken: `refresh-${label}`,
              expiresAt: expires,
            },
          }),
        },
      ]
    : [
        {
          path: ".codex/auth.json",
          data: encode({
            tokens: {
              access_token: `e30.${Buffer.from(JSON.stringify({ iat: issued / 1000, exp: expires / 1000 })).toString("base64url")}.${label}`,
              refresh_token: `refresh-${label}`,
            },
            last_refresh: new Date(issued).toISOString(),
          }),
        },
      ];
}

let handle: PgliteTestDb | undefined;
let root: string | undefined;
afterEach(async () => {
  await handle?.close();
  handle = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

async function fixture() {
  const { db } = (handle = await tempStore());
  await withoutForeignKeys(db);
  await seed(db, (q) =>
    q.orm.insert(q.t.workspaceMember).values({
      workspaceId: "acme",
      userId: "owner",
      role: "admin",
      source: "manual",
      active: 1,
      checkedAt: at,
    }),
  );
  const dir = (root = mkdtempSync(join(tmpdir(), "paws-credential-refresh-")));
  const secretsDir = join(dir, "secrets");
  const issuer = await initializeRunnerAuthority(join(dir, "issuer"));
  const keys = new Map<string, string>();
  let now = at;
  const work = createRunnerWork({
    store: db,
    keyId: "test",
    privateKey: generateKeyPairSync("ed25519").privateKey,
    secretsDir,
    eventKey: Buffer.alloc(32),
    now: () => now,
  });
  const http = createRunnerWorkHttp(work, { log: () => {} });
  async function runner(runnerId: string) {
    await seedRunner(db, runnerId, { lastSeenAt: now });
    const key = await createRunnerKey(join(dir, runnerId));
    const cert = await issuer.issue(key.csr);
    keys.set(runnerId, readFileSync(key.keyPath, "utf8"));
    await seed(db, (q) =>
      q.orm.insert(q.t.runnerCertificate).values({
        fingerprint: cert.fingerprint,
        serial: cert.serial,
        runnerId,
        pem: cert.pem,
        notBefore: 0,
        notAfter: at * 2,
        acceptedUntil: at * 2,
      }),
    );
  }
  async function account(
    accountId: string,
    agent: RunnerCodingAgent,
    files: RunnerAgentCredentialFiles,
  ) {
    await seed(db, (q) =>
      q.orm.insert(q.t.agentAccount).values({
        id: accountId,
        workspaceId: "acme",
        ownerUserId: "owner",
        agent,
        label: accountId,
        createdAt: at,
        updatedAt: at,
      }),
    );
    await db.transaction((q) =>
      writeAgentCredentialSteps(q, secretsDir, {
        accountId,
        version: 1,
        runnerId: null,
        blob: JSON.stringify(files),
        now,
      }),
    );
    for (const runnerId of keys.keys()) {
      const bindingId = `${runnerId}-${accountId}`;
      const commandId = `command-${bindingId}`;
      await seedCommand(db, commandId, { runnerId, runId: bindingId, kind: "run" });
      await seedWork(db, bindingId, runnerId);
      await seed(
        db,
        (q) =>
          q.orm.insert(q.t.agentAccountBinding).values({
            id: bindingId,
            accountId,
            runnerId,
            workspaceId: "acme",
            agent,
            quotaScope: "unknown",
            createdAt: at,
          }),
        (q) =>
          q.orm.insert(q.t.runnerCommandAccount).values({
            commandId,
            accountId,
            bindingId,
            runnerId,
            workspaceId: "acme",
            agent,
            named: 1,
            recordedAt: at,
          }),
      );
    }
  }
  const input = (runnerId: string, accountId: string) => ({
    accountId,
    commandId: `command-${runnerId}-${accountId}`,
  });
  const post = (runnerId: string, route: string, body: object) =>
    http(
      new Request(`https://test/v1/agent-credentials/${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      runnerId,
    );
  const request = async (runnerId: string, accountId: string, afterVersion?: number) => {
    const response = await post(runnerId, "refresh", {
      ...input(runnerId, accountId),
      afterVersion,
    });
    expect(response?.status).toBe(200);
    return RunnerCredentialRefreshReplySchema.parse(await response!.json());
  };
  const publish = (
    runnerId: string,
    accountId: string,
    leaseId: string,
    files: RunnerAgentCredentialFiles,
  ) => post(runnerId, "refresh-result", { ...input(runnerId, accountId), leaseId, files });
  const unseal = (
    runnerId: string,
    accountId: string,
    reply: { version: number; sealed: string },
  ) =>
    JSON.parse(
      openForRunner(
        keys.get(runnerId)!,
        reply.sealed,
        agentCredentialContext(input(runnerId, accountId).commandId, accountId, reply.version),
      ),
    ) as RunnerAgentCredentialFiles;
  await runner("first");
  await runner("second");
  return {
    account,
    request,
    publish,
    unseal,
    post,
    advance: (ms: number) => {
      now += ms;
    },
    stored: (id: string) => db.run((q) => readAgentCredentialSteps(q, secretsDir, id)),
  };
}

for (const agent of ["claude", "codex"] as const) {
  test(`one ${agent} runner rotates the sign-in and the waiter gets only the new access token`, async () => {
    const f = await fixture();
    const old = signIn(agent, at - 3_600_000, at - 1_000, "old");
    const fresh = signIn(agent, at, at + 3_600_000, "new");
    await f.account(agent, agent, old);
    const runners = ["first", "second"];
    const replies = await Promise.all(runners.map((runner) => f.request(runner, agent)));
    const holder = replies.findIndex((reply) => reply.state === "refresh");
    const lease = replies[holder];
    expect(lease?.state).toBe("refresh");
    if (lease?.state !== "refresh") throw new Error("Missing refresh lease");
    const waiter = 1 - holder;
    expect(replies[waiter]).toEqual({ state: "wait" });
    const refresh = (files: RunnerAgentCredentialFiles) => {
      expect(files).toEqual(old);
      return fresh;
    };
    expect(
      (
        await f.publish(
          runners[holder]!,
          agent,
          lease.leaseId,
          refresh(f.unseal(runners[holder]!, agent, lease)),
        )
      )?.status,
    ).toBe(200);
    const ready = await f.request(runners[waiter]!, agent);
    expect(ready.state).toBe("ready");
    if (ready.state !== "ready") throw new Error("Waiter did not receive credential");
    const view = f.unseal(runners[waiter]!, agent, ready);
    expect(view).toEqual(rotatingRunnerCredential(fresh)!.accessFiles());
    expect(rotatingRunnerCredential(view)).toBeNull();
    expect((await f.request(runners[holder]!, agent, 1)).state).toBe("ready");
    expect(await f.stored(agent)).toMatchObject({ version: 2, refreshLease: null });
  });
}

test("abandoned leases expire and a late holder cannot overwrite a newer sign-in", async () => {
  const f = await fixture();
  const old = signIn("claude", at - 3_600_000, at - 1, "old");
  await f.account("failed", "claude", old);
  await f.account("other", "claude", old);
  const dead = await f.request("first", "failed");
  const unaffected = await f.request("first", "other");
  if (dead.state !== "refresh" || unaffected.state !== "refresh") throw new Error("Missing leases");
  const fresh = signIn("claude", at, at + 3_600_000, "fresh");
  expect((await f.publish("first", "other", unaffected.leaseId, fresh))?.status).toBe(200);
  expect(await f.request("first", "failed", dead.version)).toEqual({ state: "wait" });
  expect(await f.request("second", "failed")).toEqual({ state: "wait" });
  f.advance(RUNNER_CREDENTIAL_REFRESH_MS);
  const next = await f.request("second", "failed");
  if (next.state !== "refresh") throw new Error("Expired lease was not reclaimed");
  const older = signIn("claude", at, at + 60_000, "older");
  expect((await f.publish("first", "failed", dead.leaseId, older))?.status).toBe(409);
  expect((await f.publish("second", "failed", next.leaseId, fresh))?.status).toBe(200);
  expect((await f.publish("first", "failed", dead.leaseId, older))?.status).toBe(409);
  const legacy = await f.post("first", "../agent-credentials", {
    accountId: "failed",
    version: 3,
    files: older,
  });
  expect(await legacy?.json()).toEqual({ result: "stale_version" });
  expect(await f.stored("failed")).toMatchObject({ version: 2, blob: JSON.stringify(fresh) });
  expect(
    (
      await f.post("first", "refresh", {
        accountId: "failed",
        commandId: "command-second-failed",
      })
    )?.status,
  ).toBe(409);
});

test("setup tokens and Claude, Codex and Grok API keys never take a lease", async () => {
  const f = await fixture();
  const bypass: [string, RunnerCodingAgent, RunnerAgentCredentialFiles][] = [
    [
      "setup",
      "claude",
      [{ path: ".claude/paws-oauth.json", data: encode({ token: "sk-ant-oat01-test" }) }],
    ],
    ...(["claude", "codex", "grok"] as const).map(
      (agent): [string, RunnerCodingAgent, RunnerAgentCredentialFiles] => [
        agent,
        agent,
        [{ path: ".paws/api-key.json", data: encode({ kind: "api_key", agent, key: "fake" }) }],
      ],
    ),
  ];
  for (const [id, agent, files] of bypass) {
    await f.account(id, agent, files);
    const reply = await f.request("first", id);
    if (reply.state !== "ready") throw new Error("Non-rotating account required a lease");
    expect(f.unseal("first", id, reply)).toEqual(files);
    expect(await f.stored(id)).toMatchObject({ version: 1, refreshLease: null });
  }
});
