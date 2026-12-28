import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentAccountChecks } from "../src/account-management";
import { writeAgentCredentialSteps } from "../src/credentials";
import { createAgentAccountSteps, postgresDb } from "../src/db";
import { createFakeAgentProvider, type AgentProvider } from "../src/plugins";
import { describePglite, seed, withoutForeignKeys } from "./pglite-fixtures";

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

const expiring = (expiresAt: number): AgentProvider => {
  const provider = createFakeAgentProvider();
  return {
    ...provider,
    signIns: provider.signIns.map((signIn) =>
      signIn.kind === "token"
        ? { ...signIn, tokenHealth: () => ({ expiresAt, health: "expiring" as const }) }
        : signIn,
    ),
  };
};

describePglite((connect) => {
  test("an agent's rows say what Paws holds for it, without asking the agent", async () => {
    const { db, close } = await connect();
    const secretsDir = mkdtempSync(join(tmpdir(), "agent-checks-"));
    try {
      await withoutForeignKeys(db);
      await seed(db, (q) =>
        q.orm.insert(q.t.workspace).values({ id: "acme", name: "acme", createdAt: NOW }),
      );
      const store = postgresDb(db.orm, () => new Map([["sample-agent", "Sample agent"]]));
      const empty = await agentAccountChecks({
        store,
        secretsDir,
        workspaceId: "acme",
        now: NOW,
        agents: [{ id: "sample-agent", label: "Sample agent", provider: null }],
      });
      expect(empty).toMatchObject([
        { ok: false, fix: "Add an account under Settings › Agent accounts." },
      ]);
      const account = await store.run((q) =>
        createAgentAccountSteps(q, {
          workspaceId: "acme",
          ownerUserId: "ada",
          agent: "sample-agent",
          label: "Personal",
          now: NOW,
        }),
      );
      const run = (provider: AgentProvider | null) =>
        agentAccountChecks({
          store,
          secretsDir,
          workspaceId: "acme",
          now: NOW,
          agents: [
            { id: "sample-agent", label: "Sample agent", provider },
            { id: "other", label: "Other", provider: null },
          ],
        });
      const brief = (rows: Awaited<ReturnType<typeof run>>) =>
        rows.map(({ name, ok, warn, note, owner }) => [name, ok, warn ?? note ?? false, owner]);

      expect(brief(await run(null))).toEqual([
        ["sample-agent-accounts", false, false, "agent-provider:sample-agent"],
        ["other-accounts", true, true, "agent-provider:other"],
      ]);

      await store.transaction((q) =>
        writeAgentCredentialSteps(q, secretsDir, {
          accountId: account.id,
          runnerId: null,
          version: 1,
          now: NOW,
          blob: JSON.stringify([{ path: "sample.json", data: "e30=" }]),
        }),
      );
      const rows = await run(expiring(NOW + 10 * DAY));
      expect(rows.find(({ name }) => name === "sample-agent-accounts")).toMatchObject({
        ok: true,
        detail: "1 of 1 account signed in",
      });
      expect(rows.find(({ name }) => name.startsWith("sample-agent-token-"))).toMatchObject({
        label: "Personal",
        ok: true,
        warn: true,
        detail: `its token expires on ${new Date(NOW + 10 * DAY).toISOString().slice(0, 10)}`,
      });
      expect(
        (await run(expiring(NOW - DAY))).find(({ name }) => name.startsWith("sample-agent-token-")),
      ).toMatchObject({ ok: false });

      const broken = createFakeAgentProvider();
      const throwing: AgentProvider = {
        ...broken,
        signIns: broken.signIns.map((signIn) =>
          signIn.kind === "token"
            ? {
                ...signIn,
                tokenHealth: () => {
                  throw new Error("secret-token-value");
                },
              }
            : signIn,
        ),
      };
      const quiet = await run(throwing);
      expect(quiet.some(({ name }) => name.startsWith("sample-agent-token-"))).toBe(false);
      expect(JSON.stringify(quiet)).not.toContain("secret-token-value");
    } finally {
      rmSync(secretsDir, { recursive: true, force: true });
      await close();
    }
  });
});
