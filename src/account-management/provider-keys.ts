import { z } from "zod";
import { readBody, send } from "../http-contract";
import { accountContracts as contracts } from "./http-contracts";
import { pluginCall } from "../agent-auth";
import { API_KEY_FILE, savedProviderKeySteps, writeAgentCredentialSteps } from "../credentials";
import {
  addProviderKeyAccountSteps,
  agentAuthFailureSteps,
  memberKeyFailureSteps,
  agentCredentialCiphertextSteps,
  bindToOwnerRunnersSteps,
  emitJobReady,
  lockWorkspaceKeysSteps,
  providerKeyAccountsSteps,
  providerKeyOwnersSteps,
  removeAgentAccountSteps,
  removeProviderKeySteps,
  setAgentAccountEnabledSteps,
  stillWorkspaceAdminSteps,
  workspacePluginOffSteps,
  type Db,
  type KeyOwner,
  type Q,
  type Steps,
} from "../db";
import { journal } from "../journal";
import { INFERENCE_PROTOCOLS } from "../core";
import {
  isOwnAgent,
  takesKey,
  type AgentWithSignIns,
  type InferenceProvider,
  type KeyProvider,
  type OptionText,
} from "../plugins";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";

const CHECK_MS = 20_000;

export type KeyHost = {
  store: Db;
  secretsDir?: string;
  now?: () => number;
  inferenceProviders?: readonly InferenceProvider[];
  agents: () => readonly AgentWithSignIns[];
};

export const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

/* Why: An agent works with a key when it shares a format with the provider. Runners know the way to another maker only for the agents that Paws ships, and not to one that the agent signs in to with a plan. */
function agentsWith(provider: KeyProvider, agents: readonly AgentWithSignIns[]) {
  const { name: maker } = provider.definition;
  return agents.filter(
    ({ definition: { name }, inference, signIns }) =>
      INFERENCE_PROTOCOLS.some(
        (format) => inference.protocols.includes(format) && provider.endpoints[format],
      ) &&
      (inference.ownProvider === maker ||
        (isOwnAgent(name) && !signIns.some((method) => method.provider === maker))),
  );
}

export const keyProviders = ({ inferenceProviders = [] }: Pick<KeyHost, "inferenceProviders">) =>
  inferenceProviders.filter(takesKey);

/* Security: A provider's own error can repeat the key, so only the provider's name is journaled. */
export async function checkProviderKey(provider: KeyProvider, key: string) {
  try {
    const accepted = await pluginCall(
      provider.label,
      () => provider.checkKey(key, AbortSignal.timeout(CHECK_MS)),
      z.boolean(),
    );
    return accepted ? "accepted" : "refused";
  } catch {
    journal(`${provider.label} could not be reached to check a key.`);
    return "unreachable";
  }
}

type KeyWrite = KeyOwner & { provider: KeyProvider; key: string; now: number };

function* writeKeySteps(
  q: Q,
  secretsDir: string,
  { provider, key, now, ...owner }: KeyWrite,
  agent: string,
  existing?: string,
): Steps<void> {
  const { name } = provider.definition;
  const accountId =
    existing ??
    (yield* addProviderKeyAccountSteps(q, {
      ...owner,
      agent,
      provider: name,
      label: provider.label,
      now,
    }));
  const previous = yield* agentCredentialCiphertextSteps(q, accountId);
  const data = Buffer.from(JSON.stringify({ kind: "api_key", agent, key })).toString("base64");
  const written = yield* writeAgentCredentialSteps(q, secretsDir, {
    accountId,
    runnerId: null,
    version: (previous?.version ?? 0) + 1,
    now,
    blob: JSON.stringify([{ path: API_KEY_FILE, data }]),
    replaced: true,
    signInMethod: name,
    auth: "api_key",
  });
  if (written !== "written") throw new Error("Agent credential write conflicted");
  const { workspaceId } = owner;
  yield* setAgentAccountEnabledSteps(q, { workspaceId, accountId, enabled: true, now });
  yield* bindToOwnerRunnersSteps(q, accountId, now);
}

/* Invariant: Every agent holds the same key of a provider. An agent that can't use it now holds none, so an older key never comes back with it. */
export function* saveProviderKeySteps(
  q: Q,
  secretsDir: string,
  { agents, ...input }: KeyWrite & { agents: readonly AgentWithSignIns[] },
): Steps<void> {
  const { workspaceId, provider, now } = input;
  yield* lockWorkspaceKeysSteps(q, workspaceId);
  const saved = yield* providerKeyAccountsSteps(q, input, provider.definition.name);
  const usable = agentsWith(provider, agents).map(({ definition }) => definition.name);
  for (const { id, agent } of saved)
    if (!usable.includes(agent))
      yield* removeAgentAccountSteps(q, { workspaceId, accountId: id, now });
  for (const agent of usable)
    yield* writeKeySteps(q, secretsDir, input, agent, saved.find((row) => row.agent === agent)?.id);
}

/* Why: An agent installed after a key was saved gets it here, once it runs. */
export async function shareProviderKeys(host: KeyHost & { secretsDir: string }) {
  const { store, secretsDir } = host;
  let shared = false;
  for (const { provider: name, ...owner } of await store.run(providerKeyOwnersSteps)) {
    const provider = keyProviders(host).find(({ definition }) => definition.name === name);
    if (!provider) continue;
    const usable = agentsWith(provider, host.agents()).map(({ definition }) => definition.name);
    try {
      const added = await store.transaction(function* (q) {
        yield* lockWorkspaceKeysSteps(q, owner.workspaceId);
        const saved = yield* providerKeyAccountsSteps(q, owner, name);
        const missing = usable.filter((agent) => !saved.some((row) => row.agent === agent));
        if (!saved.length || !missing.length) return false;
        const ids = saved.map(({ id }) => id);
        const key = yield* savedProviderKeySteps(q, secretsDir, ids);
        if (key === null) return false;
        const now = host.now?.() ?? Date.now();
        for (const agent of missing)
          yield* writeKeySteps(q, secretsDir, { ...owner, provider, key, now }, agent);
        return true;
      });
      shared ||= added;
    } catch {
      // Security: The error may hold the key. The other keys must still reach their agents.
      journal(`Paws could not share a saved ${provider.label} key with a new agent.`);
    }
  }
  if (shared) emitJobReady(store);
}

export type ProviderKeyState = {
  name: string;
  label: string;
  /* Why: Null when the plugin that writes it is gone. */
  key: OptionText | null;
  saved: boolean;
  state: "ready" | "missing" | "refused" | "used-up" | "off" | "not-installed";
  agents: string[];
};

export function* providerKeyStatesSteps(
  q: Q,
  owner: KeyOwner,
  host: Pick<KeyHost, "inferenceProviders" | "agents" | "now">,
): Steps<ProviderKeyState[]> {
  const now = host.now?.() ?? Date.now();
  const accounts = yield* providerKeyAccountsSteps(q, owner);
  const states: ProviderKeyState[] = [];
  for (const provider of keyProviders(host)) {
    const { name } = provider.definition;
    const { label, key } = provider;
    const saved = accounts.filter((row) => row.provider === name);
    let state: ProviderKeyState["state"] = saved.length ? "ready" : "missing";
    if (yield* workspacePluginOffSteps(q, owner.workspaceId, "inference-provider:" + name))
      state = "off";
    else
      for (const { id } of saved) {
        const workspace = yield* agentAuthFailureSteps(q, id);
        const failed = workspace
          ? workspace.reason === "used-up"
            ? "used-up"
            : "refused"
          : yield* memberKeyFailureSteps(q, id, now);
        if (failed && state !== "used-up") state = failed;
      }
    const agents = agentsWith(provider, host.agents()).map((agent) => agent.label);
    states.push({ name, label, key, saved: saved.length > 0, state, agents });
  }
  for (const { provider: name, label } of accounts)
    if (!states.some((row) => row.name === name))
      states.push({ name, label, key: null, saved: true, state: "not-installed", agents: [] });
  return states;
}

/* Invariant: A workspace's own keys and a member's keys take the same path. Only an admin edits the workspace's. */
export async function providerKeyRequest(
  request: Request,
  { workspaceId, userId, role }: WorkspacePrincipal,
  host: KeyHost,
  { name, workspace, check }: { name: string; workspace: boolean; check: boolean },
) {
  const { store, secretsDir } = host;
  const owner = { workspaceId, ownerUserId: workspace ? null : userId };
  const now = () => host.now?.() ?? Date.now();
  const allowed = (q: Q) => stillWorkspaceAdminSteps(q, { workspaceId, userId });
  if (check && request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const save = workspace ? contracts.saveWorkspace : contracts.save;
  const action = check ? (workspace ? contracts.checkWorkspaceKey : contracts.checkKey) : save;
  const remove = workspace ? contracts.removeWorkspace : contracts.removeKey;
  const refused = () =>
    send(request.method === "DELETE" ? contracts.removeWorkspace : action, 403, {
      error: "Only workspace admins can manage workspace keys.",
    });
  if (workspace && !isWorkspaceAdmin(role)) return refused();
  if (request.method === "DELETE") {
    const removed = await store.transaction(function* (q) {
      yield* lockWorkspaceKeysSteps(q, workspaceId);
      if (workspace && !(yield* allowed(q))) return false;
      yield* removeProviderKeySteps(q, { ...owner, provider: name, now: now() });
      return true;
    });
    return removed ? send(remove, 200, { ok: true }) : refused();
  }
  if (!check && request.method !== "PUT") return json({ error: "Method not allowed" }, 405);
  if (!secretsDir) return send(action, 503, { error: "Paws can't access keys here." });
  const provider = keyProviders(host).find(({ definition }) => definition.name === name);
  if (!provider)
    return send(action, 404, { error: "This provider isn't installed or takes no API key." });
  const { label } = provider;
  if (await store.run((q) => workspacePluginOffSteps(q, workspaceId, "inference-provider:" + name)))
    return send(action, 409, {
      error: `${label} is off in this workspace. Turn it on under Plugins.`,
    });
  const agents = host.agents();
  if (!agentsWith(provider, agents).length)
    return send(action, 409, { error: `No installed agent works with ${label}.` });
  // Security: Only the session selects the owner. Check the saved key without returning or replacing it.
  const key = check
    ? await store.transaction(function* (q) {
        yield* lockWorkspaceKeysSteps(q, workspaceId);
        if (workspace && !(yield* allowed(q))) return false;
        const accounts = yield* providerKeyAccountsSteps(q, owner, name);
        return yield* savedProviderKeySteps(
          q,
          secretsDir,
          accounts.map(({ id }) => id),
        );
      })
    : (await readBody(save, request, 24 * 1024)).key;
  if (key === false) return refused();
  if (!key) return send(action, 404, { error: "No saved key for this provider." });
  const checked = await checkProviderKey(provider, key);
  if (checked === "refused")
    return send(action, 400, { error: `This key was not accepted by ${label}.` });
  if (checked === "unreachable")
    return send(action, 503, {
      error: `${label} could not be reached to check the key. Try again.`,
    });
  if (check) return send(action, 200, { ok: true });
  const saved = await store.transaction(function* (q) {
    yield* lockWorkspaceKeysSteps(q, workspaceId);
    if (workspace && !(yield* allowed(q))) return false;
    yield* saveProviderKeySteps(q, secretsDir, { ...owner, provider, agents, key, now: now() });
    return true;
  });
  if (!saved) return refused();
  emitJobReady(store);
  return send(save, 200, { ok: true });
}
