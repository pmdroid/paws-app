import { ownAgents } from "./plugin-sources";
import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { createAccountManagement } from "../src/account-management";
import { readAgentCredentialSteps } from "../src/credentials";
import {
  agentCredentialCiphertextSteps,
  changeWorkspaceRevocation,
  getAgentAccountSteps,
  listAgentBindingsSteps,
  providerKeyAccountsSteps,
  putWorkspaceUser,
  setAgentAccountEnabled,
  syncWorkspaceMember,
} from "../src/db";
import type { WorkspacePrincipal } from "../src/workspace";
import { tempHome } from "./helpers";
import { testInferenceProviders } from "./inference-catalogue";
import { tempStore } from "./pglite";
import { workspaceWithRunners } from "./runner-slot-fixture";

test("workspace keys are checked by their provider and stored encrypted without runner bindings", async () => {
  const { db, close } = await tempStore();
  const secretsDir = tempHome();
  try {
    const { workspace, userId, pair } = await workspaceWithRunners(db);
    const workspaceId = workspace.id;
    const admin: WorkspacePrincipal = {
      workspaceId,
      userId,
      role: "admin",
      teamIds: [],
      authenticatedAt: 1,
    };
    const other = await putWorkspaceUser(db, {
      id: "other",
      linearUserId: "other",
      email: "other@example.invalid",
      name: "Other",
    });
    await syncWorkspaceMember(db, {
      workspaceId,
      userId: other,
      role: "admin",
      active: true,
      teamIds: [],
      now: 1,
    });
    const second = { ...admin, userId: other };
    const member = { ...admin, role: "member" as const };
    const checked = testInferenceProviders(["sk-first", "sk-next", "sk-latest"]);
    const agents = ownAgents();
    let machine = false;
    let whileChecking: (() => Promise<unknown>) | null = null;
    const api = createAccountManagement({
      canRunWork: async () => {
        await whileChecking?.();
        return machine;
      },
      store: db,
      secretsDir,
      providers: agents,
      agents: () => agents,
      inferenceProviders: checked.providers,
    });
    const send = async (method: string, provider: string, body?: unknown, who = admin) => {
      const response = (await api(
        new Request(
          `https://paws.invalid/api/runners/agent-accounts/workspace/provider-keys/${provider}`,
          { method, ...(body ? { body: JSON.stringify(body) } : {}) },
        ),
        who,
      ))!;
      const text = await response.text();
      expect(text).not.toContain("sk-");
      return { status: response.status, ...JSON.parse(text) };
    };
    const put = (provider: string, key: string, who = admin) => send("PUT", provider, { key }, who);
    const accounts = (provider?: string) =>
      db.run((q) => providerKeyAccountsSteps(q, { workspaceId, ownerUserId: null }, provider));
    expect((await put("north", "sk-first", member)).status).toBe(403);
    expect((await send("PUT", "north", { token: "sk-secret" })).status).toBe(400);
    expect((await send("PUT", "north", { key: "sk-first", auth: "subscription" })).status).toBe(
      400,
    );
    expect((await put("nowhere", "sk-first")).status).toBe(404);
    expect((await send("POST", "north")).status).toBe(405);
    expect((await send("POST", "north/check")).status).toBe(404);
    expect(checked.checks).toEqual([]);
    expect(await put("north", "sk-invalid")).toEqual({
      status: 400,
      error: "This key was not accepted by North.",
    });
    expect(await accounts()).toEqual([]);
    const payer = async (method: string, body?: unknown, who = admin) => {
      const response = (await api(
        new Request("https://paws.invalid/api/runners/agent-accounts/payer", {
          method,
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
        who,
      ))!;
      const answer = (await response.json()) as {
        payer?: string;
        error?: string;
        changed?: boolean;
        machines?: boolean;
        keys?: unknown;
      };
      return { status: response.status, ...answer };
    };
    expect(await payer("GET", undefined, member)).toEqual({ status: 200, payer: "member" });
    expect((await payer("PUT", { payer: "workspace" }, member)).status).toBe(403);
    expect((await payer("PUT", { payer: "nobody" })).status).toBe(400);
    const choose = () => payer("PUT", { payer: "workspace", from: "member" });
    expect(await choose()).toEqual({
      status: 409,
      error: "The workspace has no provider key yet. Save one first.",
    });
    for (const provider of ["anthropic", "north"])
      expect((await put(provider, "sk-first")).status).toBe(200);
    expect((await accounts()).map((row) => `${row.agent} ${row.label}`)).toEqual([
      "claude Anthropic",
      "claude North",
      "codex North",
      "opencode Anthropic",
      "opencode North",
    ]);
    expect((await send("POST", "north/check", undefined, member)).status).toBe(403);
    expect(await send("POST", "north/check")).toEqual({ status: 200, ok: true });
    const off = (await accounts("north"))[0]!.id;
    await setAgentAccountEnabled(db, { workspaceId, accountId: off, enabled: false, now: 2 });
    expect((await put("north", "sk-first")).status).toBe(200);
    expect(await db.run((q) => getAgentAccountSteps(q, workspaceId, off))).toMatchObject({
      enabled: true,
    });
    expect(await choose()).toMatchObject({
      status: 409,
      error: expect.stringContaining("VM host"),
    });
    machine = true;
    checked.setOffline(true);
    expect((await choose()).status).toBe(503);
    checked.setOffline(false);
    const { key } = checked.providers[0]!;
    const agentsOf = { anthropic: ["Claude", "OpenCode"], north: ["Claude", "Codex", "OpenCode"] };
    expect(await payer("GET")).toEqual({
      status: 200,
      payer: "member",
      machines: true,
      keys: [
        {
          name: "anthropic",
          label: "Anthropic",
          key,
          saved: true,
          state: "ready",
          agents: agentsOf.anthropic,
        },
        {
          name: "openai",
          label: "OpenAI",
          key,
          saved: false,
          state: "missing",
          agents: ["Codex", "OpenCode"],
        },
        { name: "north", label: "North", key, saved: true, state: "ready", agents: agentsOf.north },
        {
          name: "south",
          label: "South",
          key,
          saved: false,
          state: "missing",
          agents: ["Codex", "OpenCode"],
        },
      ],
    });
    expect(await payer("PUT", { payer: "workspace", from: "workspace" })).toMatchObject({
      status: 409,
      changed: true,
    });
    expect((await payer("GET")).payer).toBe("member");
    for (const change of [() => put("north", "sk-next"), () => send("DELETE", "north")]) {
      whileChecking = change;
      expect(await choose()).toMatchObject({ status: 409, changed: true });
      whileChecking = null;
      expect((await payer("GET")).payer).toBe("member");
    }
    expect(await accounts("north")).toEqual([]);
    expect((await put("north", "sk-first")).status).toBe(200);
    expect(await choose()).toEqual({ status: 200, payer: "workspace" });
    expect((await payer("GET")).payer).toBe("workspace");
    const original = await accounts();
    const north = await accounts("north");
    expect(north.map((row) => row.agent)).toEqual(["claude", "codex", "opencode"]);
    checked.setOffline(true);
    expect(await put("north", "sk-next")).toEqual({
      status: 503,
      error: "North could not be reached to check the key. Try again.",
    });
    checked.setOffline(false);
    expect((await put("north", "sk-invalid")).status).toBe(400);
    const versions = () =>
      Promise.all(
        north.map(
          async ({ id }) => (await db.run((q) => agentCredentialCiphertextSteps(q, id)))?.version,
        ),
      );
    expect(await versions()).toEqual([1, 1, 1]);
    const replaced = await Promise.all([
      put("north", "sk-next"),
      put("north", "sk-latest", second),
    ]);
    expect(replaced.map((r) => r.status)).toEqual([200, 200]);
    expect(await versions()).toEqual([3, 3, 3]);
    const keys = new Set<string>();
    for (const { agent, id } of north) {
      const account = await db.run((q) => getAgentAccountSteps(q, workspaceId, id));
      expect(account.ownerUserId).toBeNull();
      const stored = await db.run((q) => agentCredentialCiphertextSteps(q, id));
      expect(stored?.runnerId).toBeNull();
      const files = JSON.parse(
        (await db.run((q) => readAgentCredentialSteps(q, secretsDir, id)))!.blob!,
      );
      expect(stored?.ciphertext).not.toContain(files[0].data);
      const saved = JSON.parse(Buffer.from(files[0].data, "base64").toString());
      expect(saved).toMatchObject({ agent, kind: "api_key" });
      keys.add(saved.key);
    }
    expect(keys.size).toBe(1);
    expect(["sk-next", "sk-latest"]).toContain([...keys][0]!);
    await pair("runner");
    for (const row of original)
      expect(await db.run((q) => listAgentBindingsSteps(q, workspaceId, row.id))).toEqual([]);
    await changeWorkspaceRevocation(db, {
      workspaceId,
      userId,
      actorId: other,
      revoked: true,
      now: Date.now(),
    });
    expect(await accounts()).toEqual(original);
    expect((await send("DELETE", "north", undefined, member)).status).toBe(403);
    expect((await send("POST", "north/check", undefined, admin)).status).toBe(403);
    expect((await send("DELETE", "north", undefined, admin)).status).toBe(403);
    expect((await put("north", "sk-first", admin)).status).toBe(403);
    expect((await send("DELETE", "north", undefined, second)).status).toBe(200);
    for (const { id } of north)
      expect((await db.run((q) => readAgentCredentialSteps(q, secretsDir, id)))?.blob).toBeNull();
    expect((await accounts()).map((row) => row.provider)).toEqual(["anthropic", "anthropic"]);
  } finally {
    await close();
    rmSync(secretsDir, { force: true, recursive: true });
  }
});
