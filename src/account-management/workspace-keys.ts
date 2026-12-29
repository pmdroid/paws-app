import { readBody, send } from "../http-contract";
import { accountContracts as contracts } from "./http-contracts";
import {
  claimWorkspaceKeyCheckSteps,
  emitJobReady,
  failedWorkspaceKeysSteps,
  lockWorkspaceKeysSteps,
  providerKeyAccountsSteps,
  setWorkspacePayerSteps,
  workspaceKeyPassedSteps,
  workspaceKeyVersionsSteps,
  workspacePayerSteps,
} from "../db";
import { savedProviderKeySteps } from "../credentials";
import { keyHasCredit } from "../helper-models";
import { journalCaught } from "../journal";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import {
  checkProviderKey,
  json,
  keyProviders,
  providerKeyStatesSteps,
  type KeyHost,
} from "./provider-keys";

type Host = KeyHost & {
  canRunWork?: (principal: WorkspacePrincipal) => Promise<boolean>;
  agentAuth?: { signOutUnusedPersonal?(workspaceId: string): Promise<void> };
};

type RecheckHost = Omit<KeyHost, "agents"> & { secretsDir: string; fetch?: typeof fetch };

export async function recheckWorkspaceKeys(host: RecheckHost) {
  const { store, secretsDir } = host;
  const failed = await store.run((q) => failedWorkspaceKeysSteps(q));
  // Why: Every agent holds the same key of a provider, so one check answers for all of them.
  const keys = Map.groupBy(failed, (row) => `${row.workspaceId}:${row.provider}`);
  for (const rows of keys.values()) {
    const provider = keyProviders(host).find(
      ({ definition }) => definition.name === rows[0]!.provider,
    );
    if (!provider) continue;
    const startedAt = host.now?.() ?? Date.now();
    const claims: { id: string; claimed: string }[] = [];
    for (const row of rows) {
      const claimed = await store.transaction((q) =>
        claimWorkspaceKeyCheckSteps(q, row, startedAt),
      );
      if (claimed) claims.push({ id: row.id, claimed });
    }
    if (!claims.length) continue;
    const key = await store.transaction((q) =>
      savedProviderKeySteps(
        q,
        secretsDir,
        claims.map(({ id }) => id),
      ),
    );
    if (key === null) continue;
    const usedUp = rows.filter(({ reason }) => reason === "used-up");
    const passed = usedUp.length
      ? await keyHasCredit(store, {
          provider: provider.definition.name,
          key,
          models: usedUp.flatMap(({ model }) => model ?? []),
          ...(host.fetch ? { fetch: host.fetch } : {}),
        })
      : (await checkProviderKey(provider, key)) === "accepted";
    if (!passed) continue;
    await store.transaction(function* (q) {
      for (const { id, claimed } of claims)
        yield* workspaceKeyPassedSteps(q, id, claimed, startedAt);
    });
    emitJobReady(store);
  }
}

async function payerView(principal: WorkspacePrincipal, host: Host) {
  const owner = { workspaceId: principal.workspaceId, ownerUserId: null };
  const { payer, keys } = await host.store.run(function* (q) {
    return {
      payer: yield* workspacePayerSteps(q, owner.workspaceId),
      keys: yield* providerKeyStatesSteps(q, owner, host),
    };
  });
  if (!isWorkspaceAdmin(principal.role)) return { payer };
  return { payer, machines: (await host.canRunWork?.(principal)) ?? false, keys };
}

/* Why: One accepted key is enough. Work that names another provider says that its key is missing. */
async function keyProblem(workspaceId: string, host: Host): Promise<Response | null> {
  const { store, secretsDir } = host;
  const owner = { workspaceId, ownerUserId: null };
  const states = await store.run((q) => providerKeyStatesSteps(q, owner, host));
  const usable = states.filter(({ saved, state }) => saved && state !== "off");
  let unreachable = false;
  for (const provider of keyProviders(host)) {
    const { name } = provider.definition;
    // Why: A key without credit still passes the provider's check.
    if (!secretsDir || !usable.some((row) => row.name === name && row.state !== "used-up"))
      continue;
    const key = await store.transaction(function* (q) {
      const ids = (yield* providerKeyAccountsSteps(q, owner, name)).map(({ id }) => id);
      return yield* savedProviderKeySteps(q, secretsDir, ids);
    });
    const checked = key === null ? "refused" : await checkProviderKey(provider, key);
    if (checked === "accepted") return null;
    unreachable ||= checked === "unreachable";
  }
  if (unreachable)
    return send(contracts.setPayer, 503, {
      error: "The workspace's keys could not be checked. Try again.",
    });
  return usable.length
    ? send(contracts.setPayer, 409, {
        error: "No provider accepts the workspace's keys. Save a working key first.",
      })
    : send(contracts.setPayer, 409, {
        error: "The workspace has no provider key yet. Save one first.",
      });
}

export async function workspacePayer(request: Request, principal: WorkspacePrincipal, host: Host) {
  const { store } = host;
  if (request.method === "GET") return send(contracts.payer, 200, await payerView(principal, host));
  if (!isWorkspaceAdmin(principal.role))
    return send(contracts.setPayer, 403, {
      error: "Only workspace admins can choose who pays for work.",
    });
  if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405);
  const { payer, from } = await readBody(contracts.setPayer, request, 24 * 1024);
  const { workspaceId } = principal;
  const checked =
    payer === "workspace"
      ? await store.run((q) => workspaceKeyVersionsSteps(q, workspaceId))
      : null;
  if (payer === "workspace") {
    const problem = await keyProblem(workspaceId, host);
    if (problem) return problem;
    if (!(await host.canRunWork?.(principal)))
      return send(contracts.setPayer, 409, {
        error: "No VM host or cloud provider can run work yet. Set one up first.",
      });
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
  if (!saved)
    return send(contracts.setPayer, 409, {
      error: "Another admin changed who pays or a key.",
      changed: true,
    });
  if (payer === "workspace")
    await host.agentAuth
      ?.signOutUnusedPersonal?.(workspaceId)
      .catch((error) => journalCaught(error, "account-management.workspace-pay", null));
  return send(contracts.setPayer, 200, { payer });
}
