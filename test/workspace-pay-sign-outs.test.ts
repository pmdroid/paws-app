import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { rmSync } from "node:fs";
import { agentAccountChecks, createAccountManagement } from "../src/account-management";
import { createAgentAuth } from "../src/agent-auth";
import { writeAgentCredentialSteps } from "../src/credentials";
import {
  agentCredentialCiphertextSteps,
  bindAgentAccountSteps,
  createAgentAccountSteps,
  getAgentAccountSteps,
  setWorkspacePayerSteps,
  updateSettingSteps,
  type Db,
} from "../src/db";
import type { AgentWithSignIns } from "../src/plugins";
import { tempHome } from "./helpers";
import { testInferenceProviders } from "./inference-catalogue";
import { tempStore } from "./pglite";
import { insertWorkItemSteps, seed, withoutForeignKeys } from "./pglite-fixtures";
import { fakeAgent, ownAgent } from "./plugin-sources";
import type { WorkItemState } from "../src/core";

const NOW = 1_800_000_000_000;
const ACTION = "agent-accounts.signed-out-for-workspace-pay";

async function setup(run: (s: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const { db, close } = await tempStore();
  const secretsDir = tempHome();
  try {
    await run(await fixture(db, secretsDir));
  } finally {
    await close();
    rmSync(secretsDir, { force: true, recursive: true });
  }
}

async function fixture(db: Db, secretsDir: string) {
  await withoutForeignKeys(db);
  for (const id of ["acme", "globex"])
    await seed(db, (q) => q.orm.insert(q.t.workspace).values({ id, name: id, createdAt: NOW }));
  for (const id of ["ada", "bo"])
    await seed(db, (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id, linearUserId: id, name: id, email: `${id}@example.invalid` }),
    );
  await seed(db, (q) =>
    q.orm.insert(q.t.workspaceMember).values({
      workspaceId: "acme",
      userId: "ada",
      role: "admin",
      source: "manual",
      active: 1,
      checkedAt: NOW,
    }),
  );
  const revoked: string[] = [];
  const base = fakeAgent("claude");
  const provider: AgentWithSignIns = {
    ...ownAgent("claude"),
    signIns: base.signIns.map((method) => ({
      ...method,
      revoke: async ({ files }: { files: readonly { data: string }[] }) => {
        const id = Buffer.from(files[0]!.data, "base64").toString();
        revoked.push(id);
        if (id.startsWith("stuck")) throw new Error("The provider did not answer.");
      },
    })),
  };
  const auth = createAgentAuth({ store: db, secretsDir, providers: [provider], now: () => NOW });
  const add = async (workspaceId: string, ownerUserId: string | null, content = "sign-in") => {
    const { id } = await db.transaction((q) =>
      createAgentAccountSteps(q, {
        workspaceId,
        ownerUserId: ownerUserId ?? "shared",
        agent: "claude",
        now: NOW,
      }),
    );
    if (ownerUserId === null)
      await db.run((q) =>
        q.exec(
          q.orm.update(q.t.agentAccount).set({ ownerUserId }).where(eq(q.t.agentAccount.id, id)),
        ),
      );
    await db.transaction((q) =>
      writeAgentCredentialSteps(q, secretsDir, {
        accountId: id,
        runnerId: null,
        version: 1,
        now: NOW,
        signInMethod: provider.signIns[0]!.id,
        blob: JSON.stringify([
          { path: "sample.json", data: Buffer.from(content).toString("base64") },
        ]),
      }),
    );
    return id;
  };
  return {
    db,
    secretsDir,
    provider,
    auth,
    add,
    revoked,
    pay: (workspaceId: string, payer: "member" | "workspace") =>
      db.transaction((q) =>
        setWorkspacePayerSteps(q, { workspaceId, userId: "ada", payer, now: NOW }),
      ),
    signedIn: async (id: string) =>
      Boolean((await db.run((q) => agentCredentialCiphertextSteps(q, id)))?.ciphertext),
    audits: () =>
      db.run((q) =>
        q.all(
          q.orm
            .select({
              workspaceId: q.t.workspaceAccessAudit.workspaceId,
              subject: q.t.workspaceAccessAudit.subject,
            })
            .from(q.t.workspaceAccessAudit)
            .where(eq(q.t.workspaceAccessAudit.action, ACTION)),
        ),
      ),
    item: async (
      id: string,
      values: { ownerUserId: string; state: WorkItemState; paidBy: "member" | "workspace" },
    ) => {
      await db.run((q) => insertWorkItemSteps(q, id, NOW));
      await db.run((q) =>
        q.exec(q.orm.update(q.t.workItem).set(values).where(eq(q.t.workItem.id, id))),
      );
    },
    move: (id: string, state: WorkItemState) =>
      db.run((q) =>
        q.exec(q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, id))),
      ),
  };
}

test("while the workspace pays, a tick signs out personal accounts only", () =>
  setup(async ({ db, auth, add, pay, signedIn, audits, revoked }) => {
    const ada = await add("acme", "ada", "ada's");
    const shared = await add("acme", null);
    const elsewhere = await add("globex", "bo");
    await auth.tick();
    expect(await signedIn(ada)).toBe(true);
    await pay("acme", "member");
    await auth.tick();
    expect(await signedIn(ada)).toBe(true);
    expect(await audits()).toEqual([]);

    await pay("acme", "workspace");
    await Promise.all([auth.tick(), auth.tick()]);
    await auth.tick();
    expect(await signedIn(ada)).toBe(false);
    expect(await db.run((q) => getAgentAccountSteps(q, "acme", ada))).toMatchObject({
      enabled: true,
    });
    expect(await signedIn(shared)).toBe(true);
    expect(await signedIn(elsewhere)).toBe(true);
    expect(await audits()).toEqual([{ workspaceId: "acme", subject: "ada" }]);
    expect(revoked).toEqual(["ada's"]);
  }));

test("a sign-in stays until the work its member pays for ends", () =>
  setup(async ({ db, auth, add, pay, signedIn, item, move }) => {
    const ada = await add("acme", "ada");
    const bo = await add("acme", "bo");
    await item("ada-1", { ownerUserId: "ada", state: "running", paidBy: "member" });
    await item("ada-2", { ownerUserId: "ada", state: "awaiting_input", paidBy: "member" });
    await item("bo-1", { ownerUserId: "bo", state: "running", paidBy: "workspace" });
    await pay("acme", "workspace");
    await auth.tick();
    expect([await signedIn(ada), await signedIn(bo)]).toEqual([true, false]);
    await move("ada-1", "completed");
    await auth.tick();
    expect(await signedIn(ada)).toBe(true);

    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.runner).values({
          id: "vm",
          workspaceId: "acme",
          ownerUserId: "ada",
          name: "vm",
          isolation: "issue_vm",
          status: "active",
          createdAt: NOW,
        }),
      (q) =>
        q.orm.insert(q.t.issueVm).values({
          id: "issue-vm",
          itemId: "ada-2",
          workspaceId: "acme",
          memberUserId: "ada",
          runnerId: "vm",
          provider: "sample",
          state: "awake",
          createdAt: NOW,
          stateAt: NOW,
        }),
    );
    await db.transaction((q) =>
      bindAgentAccountSteps(q, {
        workspaceId: "acme",
        userId: "ada",
        accountId: ada,
        runnerId: "vm",
        now: NOW,
      }),
    );
    await db.run((q) =>
      q.exec(
        q.orm.update(q.t.workItem).set({ ownerUserId: "bo" }).where(eq(q.t.workItem.id, "ada-2")),
      ),
    );
    await auth.tick();
    expect(await signedIn(ada)).toBe(true);
    await move("ada-2", "failed");
    await auth.tick();
    expect(await signedIn(ada)).toBe(false);
  }));

test("a provider that cannot revoke does not keep the others signed in", () =>
  setup(async ({ auth, add, pay, signedIn, audits, revoked }) => {
    const ids = [await add("acme", "ada", "stuck ada"), await add("acme", "bo", "stuck bo")];
    await pay("acme", "workspace");
    await auth.tick();
    expect(await Promise.all(ids.map(signedIn))).toEqual([false, false]);
    expect(revoked.toSorted()).toEqual(["stuck ada", "stuck bo"]);
    expect(await audits()).toHaveLength(2);
  }));

test("choosing that the workspace pays signs its members out at once", () =>
  setup(async ({ db, secretsDir, provider, auth, add, signedIn }) => {
    const ada = await add("acme", "ada");
    const elsewhere = await add("globex", "bo");
    await db.run((q) => updateSettingSteps(q, "work-payer:globex", () => "workspace"));
    const api = createAccountManagement({
      store: db,
      secretsDir,
      agentAuth: auth,
      providers: [provider],
      inferenceProviders: testInferenceProviders(["sk-first"]).providers,
      canRunWork: async () => true,
    });
    const put = async (path: string, body: object) => {
      const response = await api(
        new Request(`https://paws.invalid/api/runners/agent-accounts/${path}`, {
          method: "PUT",
          body: JSON.stringify(body),
        }),
        { workspaceId: "acme", userId: "ada", role: "admin", teamIds: [], authenticatedAt: 1 },
      );
      return response!.json();
    };
    expect(await put("workspace/provider-keys/anthropic", { key: "sk-first" })).toMatchObject({
      ok: true,
    });
    expect(await put("payer", { payer: "member" })).toEqual({ payer: "member" });
    expect(await signedIn(ada)).toBe(true);
    expect(await put("payer", { payer: "workspace" })).toEqual({ payer: "workspace" });
    expect(await signedIn(ada)).toBe(false);
    expect(await signedIn(elsewhere)).toBe(true);
  }));

test("the agent check reports personal accounts only while members pay", () =>
  setup(async ({ db, secretsDir, provider, auth, add, pay }) => {
    await add("acme", "ada");
    const check = async () =>
      (
        await agentAccountChecks({
          store: db,
          secretsDir,
          workspaceId: "acme",
          now: NOW,
          agents: [{ id: "claude", label: "Claude", provider }],
        })
      ).map(({ name, detail }) => [name, detail]);
    const signedIn = [["claude-accounts", "1 of 1 account signed in"]];
    expect(await check()).toEqual(signedIn);
    await pay("acme", "workspace");
    expect(await check()).toEqual([]);
    await auth.tick();
    expect(await check()).toEqual([]);
    await pay("acme", "member");
    expect(await check()).toEqual([["claude-accounts", "0 of 1 account signed in"]]);
  }));
