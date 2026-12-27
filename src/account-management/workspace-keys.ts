import { z } from "zod";
import { SUPPORTED_AGENTS } from "../core";
import { API_KEY_FILE, readAgentCredentialSteps, writeAgentCredentialSteps } from "../credentials";
import {
  AGENT_ACCOUNT_NAMES,
  agentAccountSignInMethodSteps,
  agentCredentialCiphertextSteps,
  bindToOwnerRunnersSteps,
  claimWorkspaceKeyCheckSteps,
  editWorkspaceKeySteps,
  emitJobReady,
  failedWorkspaceKeysSteps,
  resumeAccountCredentialSteps,
  setWorkspacePayerSteps,
  lockWorkspaceKeysSteps,
  workspaceKeyAccountsSteps,
  workspaceKeyVersionsSteps,
  workspaceKeyPassedSteps,
  workspacePayerSteps,
  type Db,
  type Q,
} from "../db";
import { agentSignIn, type AgentProvider } from "../plugins";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";

const agentSchema = z.enum(SUPPORTED_AGENTS);
type Agent = z.infer<typeof agentSchema>;
export const PastedKey = z.strictObject({
  key: z
    .string()
    .trim()
    .regex(/^\S{1,512}$/),
});

export function* saveApiKeySteps(
  q: Q,
  secretsDir: string,
  accountId: string,
  agent: string,
  key: string,
  method: string,
  now: number,
  modelPin?: string,
) {
  const data = Buffer.from(JSON.stringify({ kind: "api_key", agent, key })).toString("base64");
  const previous = yield* agentCredentialCiphertextSteps(q, accountId);
  const written = yield* writeAgentCredentialSteps(q, secretsDir, {
    accountId,
    runnerId: null,
    version: (previous?.version ?? 0) + 1,
    now,
    blob: JSON.stringify([{ path: API_KEY_FILE, data }]),
    replaced: true,
    signInMethod: method,
    modelPin,
    auth: "api_key",
  });
  if (written !== "written") throw new Error("Agent credential write conflicted");
}

type Host = {
  store: Db;
  secretsDir?: string;
  requiredAgents?: () => readonly string[];
  /* Invariant: Returns undefined for an agent whose plugin isn't running. */
  provider: (agent: string) => AgentProvider | undefined;
  canRunWork?: (principal: WorkspacePrincipal) => Promise<boolean>;
  now?: () => number;
};
const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });
const forbidden = () => json({ error: "Only workspace admins can manage workspace keys." }, 403);

async function check(
  provider: Host["provider"],
  agent: Agent,
  key: string,
  storedId?: string | null,
) {
  const name = AGENT_ACCOUNT_NAMES[agent];
  try {
    const current = provider?.(agent);
    const method = current?.definition.name === agent && agentSignIn(current, "api_key", storedId);
    if (method && method.kind === "api-key") {
      if (await method.check(key)) return method.id;
      return json({ error: `${name} API key is invalid.` }, 400);
    }
  } catch {
    // Invariant: A provider error can contain the supplied key. Never forward or journal it.
    return json({ error: `${name} API key was not checked. Try again.` }, 503);
  }
  return json({ error: `${name} API key checks are unavailable.` }, 503);
}

function* savedKeySteps(q: Q, secretsDir: string, accountId: string, agent: Agent) {
  const saved = yield* readAgentCredentialSteps(q, secretsDir, accountId, true);
  const files: { path: string; data: string }[] = saved?.blob ? JSON.parse(saved.blob) : [];
  const file = files.find((f) => f.path === API_KEY_FILE);
  if (!file) return null;
  const key = PastedKey.extend({ kind: z.literal("api_key"), agent: z.literal(agent) }).parse(
    JSON.parse(Buffer.from(file.data, "base64").toString("utf8")),
  ).key;
  return { key, method: yield* agentAccountSignInMethodSteps(q, accountId) };
}

export async function recheckWorkspaceKeys(host: Host & { secretsDir: string }) {
  const { store, secretsDir, provider } = host;
  for (const failed of await store.run((q) => failedWorkspaceKeysSteps(q))) {
    const startedAt = host.now?.() ?? Date.now();
    const claimed = await store.transaction((q) =>
      claimWorkspaceKeyCheckSteps(q, failed, startedAt),
    );
    if (!claimed) continue;
    const saved = await store.transaction((q) =>
      savedKeySteps(q, secretsDir, failed.id, failed.agent),
    );
    if (
      !saved ||
      typeof (await check(provider, failed.agent, saved.key, saved.method)) !== "string"
    )
      continue;
    await store.transaction((q) => workspaceKeyPassedSteps(q, failed.id, claimed, startedAt));
    emitJobReady(store);
  }
}

export async function workspaceKeys(
  request: Request,
  principal: WorkspacePrincipal,
  host: Host,
  target?: string,
) {
  const { workspaceId, userId } = principal;
  const { store, secretsDir, provider } = host;
  const admin = isWorkspaceAdmin(principal.role);
  const method = request.method;
  if (!admin && (target || method !== "GET")) return forbidden();
  if (!target && (method === "GET" || method === "POST")) {
    const accounts = await store.run((q) => workspaceKeyAccountsSteps(q, workspaceId));
    if (!admin) return json({ configured: accounts.length > 0 });
    const required = [...new Set(host.requiredAgents?.() ?? [])].map((name) =>
      agentSchema.parse(name),
    );
    const configured = accounts.map((row) => row.agent);
    const missing = required.filter((agent) => !configured.includes(agent));
    if (method === "GET") return json({ configured, required, missing });
    if (!secretsDir || !required.length)
      return json({ error: "Workspace key checks are unavailable." }, 503);
    if (missing.length)
      return json(
        {
          error:
            "Missing workspace API keys for " +
            missing.map((a) => AGENT_ACCOUNT_NAMES[a]).join(", "),
          missing,
        },
        409,
      );
    for (const agent of required) {
      const row = accounts.find((a) => a.agent === agent)!;
      const saved = await store.transaction((q) => savedKeySteps(q, secretsDir, row.id, agent));
      if (!saved)
        return json({ error: `Missing workspace API key for ${AGENT_ACCOUNT_NAMES[agent]}.` }, 409);
      const checked = await check(provider, agent, saved.key, saved.method);
      if (typeof checked !== "string") return checked;
    }
    return json({ ready: true });
  }
  if (!target || (method !== "PUT" && method !== "DELETE"))
    return json({ error: "Unsupported workspace key operation." }, 405);
  const agent = agentSchema.parse(target);
  const remove = method === "DELETE";
  if (!remove && !secretsDir) return json({ error: "Workspace key storage is unavailable." }, 503);
  const key = remove ? null : PastedKey.parse(await request.json()).key;
  const checked = key && (await check(provider, agent, key));
  if (checked instanceof Response) return checked;
  const now = host.now?.() ?? Date.now();
  const account = await store.transaction(function* (q) {
    const row = yield* editWorkspaceKeySteps(q, { workspaceId, userId, agent, remove, now });
    if (row && key && checked) {
      yield* saveApiKeySteps(q, secretsDir!, row.id, agent, key, checked, now);
      yield* resumeAccountCredentialSteps(q, row.id, now);
      yield* bindToOwnerRunnersSteps(q, row.id, now);
    }
    return row;
  });
  if (account && !remove) emitJobReady(store);
  return account === null ? forbidden() : json({ ok: true });
}

const payerSchema = z.enum(["member", "workspace"]);
const PayerChange = z.strictObject({ payer: payerSchema, from: payerSchema.optional() });

async function payerView(principal: WorkspacePrincipal, host: Host) {
  const { workspaceId } = principal;
  const { payer, configured, failed } = await host.store.run(function* (q) {
    return {
      payer: yield* workspacePayerSteps(q, workspaceId),
      configured: (yield* workspaceKeyAccountsSteps(q, workspaceId)).map((row) => row.agent),
      failed: yield* failedWorkspaceKeysSteps(q, workspaceId),
    };
  });
  if (!isWorkspaceAdmin(principal.role)) return { payer };
  const required = host.requiredAgents?.() ?? [];
  return {
    payer,
    machines: (await host.canRunWork?.(principal)) ?? false,
    keys: SUPPORTED_AGENTS.filter(
      (agent) => required.includes(agent) || configured.includes(agent),
    ).map((agent) => ({
      agent,
      required: required.includes(agent),
      state: configured.includes(agent)
        ? (failed.find((key) => key.agent === agent)?.reason ?? "ready")
        : "missing",
    })),
  };
}

export async function workspacePayer(request: Request, principal: WorkspacePrincipal, host: Host) {
  const { store } = host;
  if (request.method === "GET") return json(await payerView(principal, host));
  if (!isWorkspaceAdmin(principal.role))
    return json({ error: "Only workspace admins can choose who pays for work." }, 403);
  if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405);
  const { payer, from } = PayerChange.parse(await request.json());
  const { workspaceId } = principal;
  const checked =
    payer === "workspace"
      ? await store.run((q) => workspaceKeyVersionsSteps(q, workspaceId))
      : null;
  if (payer === "workspace") {
    const ready = await workspaceKeys(
      new Request(request.url, { method: "POST" }),
      principal,
      host,
    );
    if (!ready.ok) return ready;
    if (!(await host.canRunWork?.(principal)))
      return json(
        { error: "No VM host or cloud provider can run work yet. Set one up first." },
        409,
      );
  }
  const now = host.now?.() ?? Date.now();
  const saved = await store.transaction(function* (q) {
    yield* lockWorkspaceKeysSteps(q, workspaceId);
    if (checked !== null && (yield* workspaceKeyVersionsSteps(q, workspaceId)) !== checked)
      return false;
    return yield* setWorkspacePayerSteps(q, {
      ...principal,
      payer,
      ...(from ? { from } : {}),
      now,
    });
  });
  return saved
    ? json({ payer })
    : json({ error: "Another admin changed who pays or a key.", changed: true }, 409);
}
