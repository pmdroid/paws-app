import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createAccountManagement } from "../src/account-management";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccountUsage, fakeApiKeyProvider } from "../src/agent-auth";
import { readAgentCredentialSteps } from "../src/credentials";
import {
  agentCredentialCiphertextSteps,
  bindAgentAccountSteps,
  centralAgentAccountsSteps,
  createAgentAccountSteps,
  duplicateAgentAccountsSteps,
  listAgentBindingsSteps,
  recordAccountObservationSteps,
  saveProviderUsageSteps,
  updateRunnerStatusSteps,
  writeAgentCredentialCiphertextSteps,
} from "../src/db";
import type { WorkspacePrincipal } from "../src/workspace";
import {
  describePglite,
  sealedCredentialSecret,
  seed,
  withoutForeignKeys,
} from "./pglite-fixtures";
import { seedRunner } from "./runner-rows";

const RUNNER = "01JRUNNER0000000000000000A";
const principal: WorkspacePrincipal = {
  workspaceId: "acme",
  userId: "ada",
  role: "admin",
  authenticatedAt: 1_800_000_000_000,
  teamIds: [],
};

const call = (method: string, path: string) =>
  createAccountManagement()(
    new Request(`http://127.0.0.1:8787${path}`, {
      method,
      ...(method === "GET" ? {} : { headers: { "content-type": "application/json" }, body: "{}" }),
    }),
    principal,
  );

test("the retired named-account routes are not handled", async () => {
  for (const [method, path] of [
    ["GET", "/api/runners/accounts"],
    ["POST", "/api/runners/accounts/01JACCOUNT000000000000000A/remove"],
  ]) {
    expect(await call(method!, path!)).toBeNull();
  }
});

test("the Runners page's health routes pass through to runner control", async () => {
  for (const [method, path] of [
    ["GET", `/api/runners/${RUNNER}/health`],
    ["GET", "/api/runners"],
  ])
    expect(await call(method!, path!)).toBeNull();
});

const NOW = 1_800_000_000_000;
type Answer = {
  id: string;
  canManage: boolean;
  accounts: Record<string, unknown>[];
};

describePglite((connect) => {
  test("a pasted Claude setup token is checked, stored centrally and bound to the owner's runners", async () => {
    const handle = await connect();
    const { db } = handle;
    const secretsDir = mkdtempSync(join(tmpdir(), "token-paste-"));
    try {
      await withoutForeignKeys(db);
      await seed(db, (q) =>
        q.orm
          .insert(q.t.workspace)
          .values({ id: "acme", linearOrganizationId: "org", name: "acme", createdAt: NOW }),
      );
      await seedRunner(db, "R1", { lastSeenAt: NOW - 5_000, ownerUserId: "ada" });
      await seedRunner(db, "R0", { lastSeenAt: NOW - 5_000, ownerUserId: "bea" });
      const accepted = new Set(["sk-ant-oat01-good"]);
      const api = createAccountManagement({
        store: db,
        secretsDir,
        now: () => NOW,
        checkClaudeToken: async (token) => accepted.has(token),
        agentAuth: {
          device: async () => {
            throw new Error("device sign-in started");
          },
        },
      });
      const send = (method: string, path: string, body?: unknown) =>
        api(
          new Request(`http://127.0.0.1:8787/api/runners/agent-accounts${path}`, {
            method,
            ...(body === undefined
              ? {}
              : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
          }),
          principal,
        ).then(async (response) => ({
          status: response!.status,
          body: (await response!.json()) as Record<string, unknown>,
        }));
      const claude = (await send("POST", "", { agent: "claude", label: "Pasted" })).body;
      expect(await send("POST", `/${claude.id}/sign-in`)).toEqual({
        status: 400,
        body: {
          error: "Claude signs in with a pasted setup token. Run claude setup-token and paste it.",
        },
      });
      const codex = (await send("POST", "", { agent: "codex", label: "Codex" })).body;
      expect(await send("POST", `/${codex.id}/sign-in`)).toEqual({
        status: 400,
        body: {
          error:
            "Codex signs in in the browser. Choose Sign in in Settings › Agent accounts and enter the code shown there.",
        },
      });
      const grok = (await send("POST", "", { agent: "grok", label: "Grok" })).body;
      expect(await send("POST", `/${grok.id}/sign-in`)).toEqual({
        status: 400,
        body: {
          error:
            "Grok signs in in the browser. Choose Sign in in Settings › Agent accounts and enter the code shown there.",
        },
      });
      const opencode = (await send("POST", "", { agent: "opencode", label: "OpenCode" })).body;
      expect(await send("POST", `/${opencode.id}/sign-in`)).toEqual({
        status: 400,
        body: {
          error:
            "OpenCode signs in in the browser. Choose Sign in in Settings › Agent accounts and enter the code shown there.",
        },
      });
      expect(await send("POST", `/${claude.id}/device`)).toEqual({
        status: 400,
        body: {
          error:
            "Claude accounts can't sign in with a browser sign-in. Use a runner sign-in, a setup token, or an API key.",
        },
      });
      expect((await send("PUT", `/${claude.id}/token`, { token: "not-a-token" })).status).toBe(400);
      expect(await send("PUT", `/${claude.id}/token`, { token: "sk-ant-oat01-bad" })).toEqual({
        status: 400,
        body: { error: "This token was not accepted by Claude." },
      });
      expect(await send("PUT", `/${codex.id}/token`, { token: "sk-ant-oat01-good" })).toEqual({
        status: 400,
        body: {
          error:
            "Codex accounts can't sign in with a setup token. Use a runner sign-in, a browser sign-in, or an API key.",
        },
      });
      expect(await db.run((q) => agentCredentialCiphertextSteps(q, String(codex.id)))).toBeNull();
      expect(await db.run((q) => agentCredentialCiphertextSteps(q, String(claude.id)))).toBeNull();
      expect(await send("PUT", `/${claude.id}/token`, { token: "sk-ant-oat01-good" })).toEqual({
        status: 200,
        body: { ok: true },
      });
      const stored = await db.run((q) =>
        readAgentCredentialSteps(q, secretsDir, String(claude.id)),
      );
      expect(stored?.runnerId).toBeNull();
      const files = JSON.parse(stored!.blob!) as { path: string; data: string }[];
      const token = JSON.parse(Buffer.from(files[0]!.data, "base64").toString());
      expect(files[0]!.path).toBe(".claude/paws-oauth.json");
      expect(token).toEqual({
        kind: "oauth_token",
        token: "sk-ant-oat01-good",
        createdAt: NOW,
        expiresAt: NOW + 365 * 86_400_000,
      });
      const bindings = await db.run((q) => listAgentBindingsSteps(q, "acme", String(claude.id)));
      expect(bindings.map((binding) => binding.runnerId)).toEqual(["R1"]);
    } finally {
      rmSync(secretsDir, { recursive: true, force: true });
      await handle.close();
    }
  });

  test("an API key is checked with the provider, stored centrally and bound to the owner's runners", async () => {
    const handle = await connect();
    const { db } = handle;
    const secretsDir = mkdtempSync(join(tmpdir(), "api-key-"));
    try {
      await withoutForeignKeys(db);
      await seed(db, (q) =>
        q.orm
          .insert(q.t.workspace)
          .values({ id: "acme", linearOrganizationId: "org", name: "acme", createdAt: NOW }),
      );
      await seedRunner(db, "R1", { lastSeenAt: NOW - 5_000, ownerUserId: "ada" });
      await seedRunner(db, "R0", { lastSeenAt: NOW - 5_000, ownerUserId: "bea" });
      const provider = fakeApiKeyProvider(["sk-good"]);
      const api = createAccountManagement({
        store: db,
        secretsDir,
        now: () => NOW,
        checkApiKey: provider.check,
      });
      const send = (method: string, path: string, body?: unknown) =>
        api(
          new Request(`http://127.0.0.1:8787/api/runners/agent-accounts${path}`, {
            method,
            ...(body === undefined
              ? {}
              : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
          }),
          principal,
        ).then(async (response) => ({
          status: response!.status,
          body: (await response!.json()) as Record<string, unknown>,
        }));
      const codex = (await send("POST", "", { agent: "codex", label: "Key" })).body;
      const id = String(codex.id);
      expect(await send("PUT", `/${id}/api-key`, { key: "sk-bad" })).toEqual({
        status: 400,
        body: { error: "This key was not accepted by OpenAI." },
      });
      provider.setOffline(true);
      expect(await send("PUT", `/${id}/api-key`, { key: "sk-good" })).toEqual({
        status: 503,
        body: { error: "OpenAI could not be reached to check the key. Try again." },
      });
      provider.setOffline(false);
      expect(await db.run((q) => agentCredentialCiphertextSteps(q, id))).toBeNull();
      expect(await db.run((q) => listAgentBindingsSteps(q, "acme", id))).toEqual([]);
      expect(await send("PUT", `/${id}/api-key`, { key: "sk-good" })).toEqual({
        status: 200,
        body: { ok: true },
      });
      expect(provider.calls.at(-1)).toEqual({
        url: "https://api.openai.com/v1/models",
        headers: { Authorization: "Bearer sk-good" },
      });
      const stored = await db.run((q) => readAgentCredentialSteps(q, secretsDir, id));
      const files = JSON.parse(stored!.blob!) as { path: string; data: string }[];
      expect(files.map((file) => file.path)).toEqual([".paws/api-key.json"]);
      expect(JSON.parse(Buffer.from(files[0]!.data, "base64").toString())).toEqual({
        kind: "api_key",
        agent: "codex",
        key: "sk-good",
      });
      const bindings = await db.run((q) => listAgentBindingsSteps(q, "acme", id));
      expect(bindings.map((binding) => binding.runnerId)).toEqual(["R1"]);
      const listed = await send("GET", "");
      expect(JSON.stringify(listed.body)).not.toContain("sk-good");
      expect((listed.body.accounts as Record<string, unknown>[])[0]).toMatchObject({
        id,
        auth: "api_key",
        usage: { limits: [], observedAt: NOW, unavailable: "Billed per use" },
      });
      let reads = 0;
      await createAccountUsage({
        store: db,
        secretsDir,
        now: () => NOW,
        readUsage: async () => {
          reads++;
          return [];
        },
      }).tick();
      expect(reads).toBe(0);
      expect((await send("DELETE", `/${id}/credential`)).status).toBe(200);
      expect(
        ((await send("GET", "")).body.accounts as Record<string, unknown>[])[0]?.credential,
      ).toBeNull();
    } finally {
      rmSync(secretsDir, { recursive: true, force: true });
      await handle.close();
    }
  });

  test("admins add, order, sign out and toggle extra usage on workspace agent accounts", async () => {
    const handle = await connect();
    const { db } = handle;
    try {
      await withoutForeignKeys(db);
      await seed(db, (q) =>
        q.orm
          .insert(q.t.workspace)
          .values({ id: "acme", linearOrganizationId: "org", name: "acme", createdAt: NOW }),
      );
      await seedRunner(db, "R0", { lastSeenAt: NOW - 5_000, ownerUserId: "bea" });
      await seedRunner(db, "R1", { lastSeenAt: NOW - 5_000, ownerUserId: "ada" });
      await seedRunner(db, "R2", { lastSeenAt: NOW - 5_000, ownerUserId: "ada" });
      await seed(db, (q) =>
        q.orm.insert(q.t.runnerHostStatus).values([
          { runnerId: "R0", runnerVersion: "9.0.0", reportedAt: NOW },
          { runnerId: "R1", runnerVersion: "0.1.0", reportedAt: NOW },
          { runnerId: "R2", runnerVersion: "9.0.0", reportedAt: NOW },
        ]),
      );
      const api = createAccountManagement({ store: db, now: () => NOW });
      const send = (method: string, path: string, body?: unknown, who = principal) =>
        api(
          new Request(`http://127.0.0.1:8787/api/runners/agent-accounts${path}`, {
            method,
            ...(body === undefined
              ? {}
              : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
          }),
          who,
        ).then(async (response) => ({
          status: response!.status,
          body: (await response!.json()) as Answer,
        }));
      const work = (await send("POST", "", { agent: "claude", label: "Work" })).body;
      const second = await send("POST", "", { agent: "claude", label: "Home" });
      expect(second).toEqual({
        status: 409,
        body: {
          error: "This member already has a Claude account. Update its sign-in here instead.",
        } as unknown as Answer,
      });
      const home = await db.transaction((q) =>
        createAgentAccountSteps(q, {
          workspaceId: "acme",
          ownerUserId: "ada",
          agent: "claude",
          label: "Home",
          now: NOW,
        }),
      );
      expect((await db.run(duplicateAgentAccountsSteps)).map((row) => row.ownerUserId)).toEqual([
        "ada",
      ]);
      expect((await send("PUT", "/order", { agent: "claude", ids: [work.id] })).status).toBe(400);
      expect(
        (await send("PUT", "/order", { agent: "claude", ids: [home.id, work.id] })).status,
      ).toBe(200);
      expect((await send("PUT", `/${work.id}/extra-usage`, { extraUsage: true })).status).toBe(200);
      expect((await send("POST", `/${home.id}/sign-in`)).status).toBe(400);
      await seed(
        db,
        (q) =>
          q.orm.insert(q.t.agentAccountCredential).values({
            accountId: home.id,
            agent: "claude",
            ciphertext: "",
            version: 1,
            updatedAt: NOW - 60_000,
            runnerId: "R2",
          }),
        sealedCredentialSecret(home.id, NOW - 60_000),
      );
      await db.transaction((q) =>
        saveProviderUsageSteps(
          q,
          { id: work.id, workspaceId: "acme", agent: "claude" },
          [{ window: "5h", usedPercent: 100, resetsAt: NOW + 3_600_000 }],
          NOW,
        ),
      );
      const listed = await send("GET", "");
      expect(listed.body.canManage).toBe(true);
      expect(listed.body.accounts).toEqual([
        {
          id: home.id,
          agent: "claude",
          label: "Home",
          position: 1,
          extraUsage: false,
          enabled: true,
          signingIn: false,
          credential: { refreshedAt: NOW - 60_000, runner: "R2" },
          usage: null,
        },
        {
          id: work.id,
          agent: "claude",
          label: "Work",
          position: 2,
          extraUsage: true,
          enabled: true,
          signingIn: false,
          credential: null,
          usage: {
            limits: [{ window: "5h", usedPercent: 100, resetsAt: NOW + 3_600_000 }],
            observedAt: NOW,
            stale: false,
          },
        },
      ]);
      expect((await send("PUT", `/${work.id}/enabled`, { enabled: false })).status).toBe(200);
      expect((await send("GET", "")).body.accounts[1]?.enabled).toBe(false);
      expect((await send("PUT", `/${work.id}/enabled`, { enabled: true })).status).toBe(200);
      expect((await send("GET", "")).body.accounts[1]?.enabled).toBe(true);
      expect((await send("DELETE", `/${home.id}/credential`)).status).toBe(200);
      expect((await send("GET", "")).body.accounts[0]?.credential).toBeNull();
      const candidates = () =>
        db
          .run((q) => centralAgentAccountsSteps(q, "acme", "claude"))
          .then((rows) => rows.map((row) => row.id));
      expect(await candidates()).toEqual([]);
      const upload = (version: number) =>
        db.transaction((q) =>
          writeAgentCredentialCiphertextSteps(q, {
            accountId: home.id,
            runnerId: "R2",
            version,
            ciphertext: "late",
            now: NOW,
          }),
        );
      expect(await upload(2)).toBe("stale_version");
      expect(await upload(3)).toBe("written");
      expect(await candidates()).toEqual([home.id]);
      expect((await send("GET", "")).body.accounts[0]?.credential).toEqual({
        refreshedAt: NOW,
        runner: "R2",
      });
      const renamed = await send("PATCH", `/${work.id}`, { label: "Studio" });
      expect(renamed.status).toBe(200);
      expect(renamed.body).toMatchObject({ id: work.id, label: "Studio" });
      expect((await send("GET", "")).body.accounts.map((entry) => entry.label)).toEqual([
        "Home",
        "Studio",
      ]);
      expect((await send("PATCH", `/${work.id}`, { label: "Home" })).status).toBe(409);
      const member = { ...principal, userId: "bea", role: "member" as const };
      expect((await send("GET", "", undefined, member)).body.canManage).toBe(true);
      expect((await send("GET", "", undefined, member)).body.accounts).toEqual([]);
      const mine = await send("POST", "", { agent: "claude", label: "Mine" }, member);
      expect(mine.status).toBe(201);
      expect((await send("GET", "", undefined, member)).body.accounts.map((a) => a.id)).toEqual([
        mine.body.id,
      ]);
      expect(
        (await send("PUT", "/order", { agent: "claude", ids: [work.id, home.id] })).status,
      ).toBe(200);
      expect(
        (await send("PUT", "/order", { agent: "claude", ids: [mine.body.id] }, member)).status,
      ).toBe(200);
      for (const [method, path, body] of [
        ["PUT", "/order", { agent: "claude", ids: [work.id, home.id] }],
        ["PUT", `/${work.id}/extra-usage`, { extraUsage: false }],
        ["POST", `/${work.id}/sign-in`, undefined],
        ["DELETE", `/${work.id}/credential`, undefined],
        ["PUT", `/${work.id}/enabled`, { enabled: false }],
        ["PATCH", `/${work.id}`, { label: "Someone else" }],
        ["DELETE", `/${work.id}`, undefined],
      ] as const)
        expect((await send(method, path, body, member)).status).toBe(403);
      expect((await send("DELETE", `/${work.id}`)).status).toBe(200);
      expect((await send("GET", "")).body.accounts.map((a) => a.id)).toEqual([home.id]);
      expect(await candidates()).toEqual([home.id]);
    } finally {
      await handle.close();
    }
  });

  test("re-enabling a signed-in account binds active owner runners activated while disabled", async () => {
    const handle = await connect();
    const { db } = handle;
    try {
      await withoutForeignKeys(db);
      await seed(db, (q) =>
        q.orm
          .insert(q.t.workspace)
          .values({ id: "acme", linearOrganizationId: "org", name: "acme", createdAt: NOW }),
      );
      await seedRunner(db, "R1", { ownerUserId: "ada", status: "paused", lastSeenAt: NOW });
      const signedIn = await db.transaction((q) =>
        createAgentAccountSteps(q, {
          workspaceId: "acme",
          ownerUserId: "ada",
          agent: "claude",
          label: "SignedIn",
          now: NOW,
        }),
      );
      const unsigned = await db.transaction((q) =>
        createAgentAccountSteps(q, {
          workspaceId: "acme",
          ownerUserId: "ada",
          agent: "codex",
          label: "Unsigned",
          now: NOW,
        }),
      );
      await seed(
        db,
        (q) =>
          q.orm.insert(q.t.agentAccountCredential).values({
            accountId: signedIn.id,
            agent: "claude",
            ciphertext: "",
            version: 1,
            updatedAt: NOW,
            runnerId: null,
          }),
        sealedCredentialSecret(signedIn.id, NOW),
      );
      const api = createAccountManagement({ store: db, now: () => NOW });
      const putEnabled = (id: string, enabled: boolean) =>
        api(
          new Request(`http://127.0.0.1:8787/api/runners/agent-accounts/${id}/enabled`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ enabled }),
          }),
          principal,
        );
      expect((await putEnabled(signedIn.id, false))!.status).toBe(200);
      expect((await putEnabled(unsigned.id, false))!.status).toBe(200);
      await db.transaction((q) =>
        updateRunnerStatusSteps(q, {
          workspaceId: "acme",
          userId: "ada",
          runnerId: "R1",
          status: "active",
          now: NOW,
        }),
      );
      expect(await db.run((q) => listAgentBindingsSteps(q, "acme", signedIn.id))).toEqual([]);
      expect((await putEnabled(signedIn.id, true))!.status).toBe(200);
      expect((await putEnabled(unsigned.id, true))!.status).toBe(200);
      expect(
        (await db.run((q) => listAgentBindingsSteps(q, "acme", signedIn.id))).map(
          (b) => b.runnerId,
        ),
      ).toEqual(["R1"]);
      expect(await db.run((q) => listAgentBindingsSteps(q, "acme", unsigned.id))).toEqual([]);
    } finally {
      await handle.close();
    }
  });

  test("enabling extra usage resets non-mismatched binding quota while preserving mismatched bindings", async () => {
    const handle = await connect();
    const { db } = handle;
    try {
      await withoutForeignKeys(db);
      await seed(db, (q) =>
        q.orm
          .insert(q.t.workspace)
          .values({ id: "acme", linearOrganizationId: "org", name: "acme", createdAt: NOW }),
      );
      await seedRunner(db, "R1", { ownerUserId: "ada", status: "active", lastSeenAt: NOW });
      await seedRunner(db, "R2", { ownerUserId: "ada", status: "active", lastSeenAt: NOW });
      const account = await db.transaction((q) =>
        createAgentAccountSteps(q, {
          workspaceId: "acme",
          ownerUserId: "ada",
          agent: "claude",
          label: "Work",
          now: NOW,
        }),
      );
      const unknownScope = await db.transaction((q) =>
        bindAgentAccountSteps(q, {
          workspaceId: "acme",
          userId: "ada",
          accountId: account.id,
          runnerId: "R1",
          now: NOW,
        }),
      );
      const mismatched = await db.transaction((q) =>
        bindAgentAccountSteps(q, {
          workspaceId: "acme",
          userId: "ada",
          accountId: account.id,
          runnerId: "R2",
          now: NOW,
        }),
      );
      await db.transaction(function* (q) {
        yield* q.exec(
          q.orm
            .update(q.t.agentAccountBinding)
            .set({ quotaScope: "unknown" })
            .where(eq(q.t.agentAccountBinding.id, unknownScope.id)),
        );
        yield* recordAccountObservationSteps(q, {
          bindingId: unknownScope.id,
          source: "result",
          sourceId: "cmd-1",
          observedAt: NOW - 60_000,
          now: NOW - 60_000,
          state: "exhausted",
          resetsAt: NOW + 3_600_000,
        });
        yield* q.exec(
          q.orm.insert(q.t.agentAccountHealth).values({
            kind: "subscription",
            scope: "binding",
            scopeId: mismatched.id,
            model: "",
            workspaceId: "acme",
            agent: "claude",
            state: "mismatched",
            source: "login_check",
            sourceId: "subscription",
            bindingId: mismatched.id,
            runnerId: "R2",
            observedAt: NOW - 60_000,
            resetsAt: null,
            nextCheckAt: null,
            failures: 1,
            updatedAt: NOW - 60_000,
          }),
        );
        yield* recordAccountObservationSteps(q, {
          bindingId: mismatched.id,
          source: "result",
          sourceId: "cmd-2",
          observedAt: NOW - 60_000,
          now: NOW - 60_000,
          state: "exhausted",
          resetsAt: NOW + 3_600_000,
        });
      });
      const api = createAccountManagement({ store: db, now: () => NOW });
      const response = await api(
        new Request(`http://127.0.0.1:8787/api/runners/agent-accounts/${account.id}/extra-usage`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ extraUsage: true }),
        }),
        principal,
      );
      expect(response!.status).toBe(200);
      const quotaRows = await db.run((q) =>
        q.all(
          q.orm
            .select({
              scopeId: q.t.agentAccountHealth.scopeId,
              nextCheckAt: q.t.agentAccountHealth.nextCheckAt,
            })
            .from(q.t.agentAccountHealth)
            .where(eq(q.t.agentAccountHealth.kind, "quota")),
        ),
      );
      const byScope = new Map(quotaRows.map((row) => [row.scopeId, row.nextCheckAt]));
      expect(byScope.get(unknownScope.id)).toBe(NOW);
      expect(byScope.get(mismatched.id)).toBeGreaterThan(NOW);
    } finally {
      await handle.close();
    }
  });
});
