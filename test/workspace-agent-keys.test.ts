import { ownAgent } from "./plugin-sources";
import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { createAccountManagement } from "../src/account-management";
import { fakeApiKeyProvider } from "../src/agent-auth";
import { readAgentCredentialSteps } from "../src/credentials";
import {
  agentCredentialCiphertextSteps,
  changeWorkspaceRevocation,
  getAgentAccountSteps,
  listAgentBindingsSteps,
  putWorkspaceUser,
  syncWorkspaceMember,
  workspaceKeyAccountsSteps,
} from "../src/db";
import type { WorkspacePrincipal } from "../src/workspace";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { workspaceWithRunners } from "./runner-slot-fixture";

test("workspace API keys use plugin checks and encrypted storage without runner bindings", async () => {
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
    const provider = fakeApiKeyProvider(["sk-first", "sk-next", "sk-latest"]);
    let machine = false;
    let whileChecking: (() => Promise<unknown>) | null = null;
    let newDefault = false;
    let removeOriginal = false;
    const api = createAccountManagement({
      canRunWork: async () => {
        await whileChecking?.();
        return machine;
      },
      store: db,
      secretsDir,
      requiredAgents: () => ["claude", "codex", "claude"],
      providers: ["claude", "codex", "opencode"].map((agent) => {
        const current = ownAgent(agent, undefined, undefined, provider.request);
        const key = current.signIns.find((m) => m.kind === "api-key")!;
        return {
          ...current,
          get defaultSignIn() {
            return newDefault
              ? { ...current.defaultSignIn, api_key: "next" }
              : current.defaultSignIn;
          },
          get signIns() {
            if (!newDefault) return current.signIns;
            const next = { ...key, id: "next", check: async () => false };
            return [...(removeOriginal ? [] : current.signIns), next];
          },
        };
      }),
    });
    const send = async (method: string, agent = "", body?: unknown, who = admin) => {
      const path =
        "https://paws.invalid/api/runners/agent-accounts/workspace-keys" +
        (agent ? "/" + agent : "");
      const response = (await api(
        new Request(path, { method, ...(body ? { body: JSON.stringify(body) } : {}) }),
        who,
      ))!;
      const text = await response.text();
      expect(text).not.toContain("sk-");
      return { status: response.status, ...JSON.parse(text) };
    };
    const put = (agent: string, key: string, who = admin) => send("PUT", agent, { key }, who);
    const accounts = () => db.run((q) => workspaceKeyAccountsSteps(q, workspaceId));
    expect((await send("GET")).configured).toEqual([]);
    expect((await put("claude", "sk-first", member)).status).toBe(403);
    expect((await send("POST", "", undefined, member)).status).toBe(403);
    expect((await send("PUT", "claude", { token: "sk-secret" })).status).toBe(400);
    expect((await send("PUT", "claude", { key: "sk-first", auth: "subscription" })).status).toBe(
      400,
    );
    expect((await put("gone-agent", "sk-first")).status).toBe(400);
    expect(provider.calls).toHaveLength(0);
    expect((await put("claude", "sk-invalid")).error).toContain("Claude");
    expect(await accounts()).toEqual([]);
    expect((await put("claude", "sk-first")).status).toBe(200);
    expect(await send("POST")).toMatchObject({ status: 409, missing: ["codex"] });
    expect(await send("GET", "", undefined, member)).toEqual({ status: 200, configured: true });
    for (const agent of ["codex", "opencode"])
      expect((await put(agent, "sk-first")).status).toBe(200);
    newDefault = true;
    expect(await send("POST")).toEqual({ status: 200, ready: true });
    removeOriginal = true;
    expect((await send("POST")).status).toBe(503);
    newDefault = false;
    expect(new Set(provider.calls.map((call) => new URL(call.url).hostname))).toEqual(
      new Set(["api.anthropic.com", "api.openai.com", "openrouter.ai"]),
    );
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
    expect(await payer("PUT", { payer: "workspace" })).toMatchObject({
      status: 409,
      error: expect.stringContaining("VM host"),
    });
    machine = true;
    provider.setOffline(true);
    expect((await payer("PUT", { payer: "workspace" })).status).toBe(503);
    provider.setOffline(false);
    expect((await payer("GET")).payer).toBe("member");
    expect(await payer("GET")).toEqual({
      status: 200,
      payer: "member",
      machines: true,
      keys: [
        { agent: "claude", required: true, state: "ready" },
        { agent: "codex", required: true, state: "ready" },
        { agent: "opencode", required: false, state: "ready" },
      ],
    });
    expect(await payer("PUT", { payer: "workspace", from: "workspace" })).toMatchObject({
      status: 409,
      changed: true,
    });
    expect((await payer("GET")).payer).toBe("member");
    for (const change of [() => put("codex", "sk-next"), () => send("DELETE", "codex")]) {
      whileChecking = change;
      expect(await payer("PUT", { payer: "workspace", from: "member" })).toMatchObject({
        status: 409,
        changed: true,
      });
      whileChecking = null;
      expect((await payer("GET")).payer).toBe("member");
    }
    expect((await put("codex", "sk-first")).status).toBe(200);
    expect(await payer("PUT", { payer: "workspace", from: "member" })).toEqual({
      status: 200,
      payer: "workspace",
    });
    expect((await payer("GET")).payer).toBe("workspace");
    const original = await accounts();
    expect(original).toHaveLength(3);
    for (const { agent, id } of original) {
      const account = await db.run((q) => getAgentAccountSteps(q, workspaceId, id));
      expect(account.ownerUserId).toBeNull();
      provider.setOffline(true);
      expect((await put(agent, "sk-next")).error).toContain("not checked");
      provider.setOffline(false);
      expect((await put(agent, "sk-invalid")).status).toBe(400);
      expect((await db.run((q) => agentCredentialCiphertextSteps(q, id)))?.version).toBe(1);
      const replaced = await Promise.all([put(agent, "sk-next"), put(agent, "sk-latest", second)]);
      expect(replaced.map((r) => r.status)).toEqual([200, 200]);
      const stored = await db.run((q) => agentCredentialCiphertextSteps(q, id));
      expect(stored?.version).toBe(3);
      expect(stored?.runnerId).toBeNull();
      const files = JSON.parse(
        (await db.run((q) => readAgentCredentialSteps(q, secretsDir, id)))!.blob!,
      );
      expect(stored?.ciphertext).not.toContain(files[0].data);
      const key = JSON.parse(Buffer.from(files[0].data, "base64").toString());
      expect(key).toMatchObject({ agent, kind: "api_key" });
      expect(["sk-next", "sk-latest"]).toContain(key.key);
    }
    await pair("runner", 1, null);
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
    expect((await send("DELETE", "codex", undefined, member)).status).toBe(403);
    expect((await send("DELETE", "codex", undefined, admin)).status).toBe(403);
    expect((await send("DELETE", "codex", undefined, second)).status).toBe(200);
    const removed = original.find((row) => row.agent === "codex")!;
    expect(
      (await db.run((q) => readAgentCredentialSteps(q, secretsDir, removed.id)))?.blob,
    ).toBeNull();
    expect((await send("POST", "", undefined, second)).missing).toEqual(["codex"]);
  } finally {
    await close();
    rmSync(secretsDir, { force: true, recursive: true });
  }
});
