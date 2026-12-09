import { createHash } from "node:crypto";
import { pawsPaths } from "../config";
import {
  isLinearAppRevokedSteps,
  listLinearInstallationRevocationsSteps,
  restoreLinearInstallationSteps,
  type Db,
  type LinearInstallationRevocation,
} from "../db";
import {
  clearLinearRefreshSteps,
  readStoredToken,
  writeStoredTokenSteps,
  readStoredTokenSteps,
  type FetchLike,
  type StoredLinearToken,
} from "../linear";
export type LinearReconnectSnapshot = {
  previous: string | null;
  grantStartedAtMs: number;
  revocations: LinearInstallationRevocation[];
};
type LinearReconnect = (
  store: Db,
  home: string,
) => Promise<{
  snapshot: LinearReconnectSnapshot;
  complete(input: { clientId: string; token: StoredLinearToken }): Promise<boolean>;
}>;

export function createLinearReconnect(options?: {
  fetch?: FetchLike;
  now?: () => number;
  snapshot?: LinearReconnectSnapshot;
}): LinearReconnect {
  return async (store, home) => {
    const paths = pawsPaths(home);
    const snapshot = options?.snapshot ?? {
      previous: fingerprint(await readStoredToken(store, paths.secretsDir)),
      grantStartedAtMs: (options?.now ?? Date.now)(),
      revocations: await store.run((q) => listLinearInstallationRevocationsSteps(q)),
    };
    const { previous, grantStartedAtMs, revocations } = snapshot;
    return {
      snapshot,
      async complete(input) {
        const next = fingerprint(input.token)!;
        if (next === previous) throw new Error("Reconnect Linear with a new authorization grant.");
        const response = await (options?.fetch ?? fetch)("https://api.linear.app/graphql", {
          method: "POST",
          headers: {
            authorization: `Bearer ${input.token.accessToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            query: "query PawsReconnect { viewer { id app organization { id } } }",
          }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) throw new Error("The new Linear authorization could not be verified.");
        const json = (await response.json()) as {
          errors?: unknown[];
          data?: { viewer?: { id?: unknown; app?: unknown; organization?: { id?: unknown } } };
        };
        const viewer = json.data?.viewer;
        if (
          json.errors !== undefined ||
          typeof viewer?.id !== "string" ||
          viewer.id.trim() === "" ||
          viewer.app !== true ||
          typeof viewer.organization?.id !== "string" ||
          viewer.organization.id.trim() === ""
        )
          throw new Error("The new Linear app installation could not be verified.");
        const identity = { organizationId: viewer.organization.id, oauthClientId: input.clientId };
        const revoked = revocations.find(
          (row) =>
            row.organizationId === identity.organizationId &&
            row.oauthClientId === identity.oauthClientId,
        );
        if (revoked && !revoked.appUserIds.includes(viewer.id))
          throw new Error(
            "The Linear app user must match a verified installation before reconnection.",
          );
        await store.transaction(function* (q) {
          if (fingerprint(yield* readStoredTokenSteps(q, paths.secretsDir)) !== previous)
            throw new Error("The stored Linear authorization changed during reconnection.");
          if (
            revoked &&
            !(yield* restoreLinearInstallationSteps(q, {
              organizationId: revoked.organizationId,
              oauthClientId: input.clientId,
              appUserId: viewer.id as string,
              generation: revoked.generation,
              grantStartedAtMs,
              credentialFingerprint: next,
            }))
          )
            throw new Error("Linear access changed during reconnection. Reconnect again.");
          if (!revoked && (yield* isLinearAppRevokedSteps(q, identity)))
            throw new Error("Linear access changed during reconnection. Reconnect again.");
          yield* writeStoredTokenSteps(q, paths.secretsDir, input.token);
          yield* clearLinearRefreshSteps(q);
        });
        return true;
      },
    };
  };
}

function fingerprint(token: StoredLinearToken | null): string | null {
  return token === null
    ? null
    : createHash("sha256")
        .update(JSON.stringify([token.accessToken, token.refreshToken]))
        .digest("hex");
}
