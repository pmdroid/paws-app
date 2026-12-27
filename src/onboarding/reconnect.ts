import { createHash } from "node:crypto";
import { pawsPaths } from "../config";
import {
  beginIssueSourceConnectSteps,
  completeIssueSourceConnectSteps,
  issueSourceInstallSteps,
  isLinearAppRevokedSteps,
  linearWorkspaceForOrganizationSteps,
  listLinearInstallationRevocationsSteps,
  restoreIssueSourceInstallSteps,
  restoreLinearInstallationSteps,
  type Db,
  type LinearInstallationRevocation,
  type Q,
  type Steps,
} from "../db";
import {
  currentLinearSignInSteps,
  linearSignInSecrets,
  saveLinearSignInSteps,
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
    const secrets = linearSignInSecrets(paths.secretsDir);
    const signedIn = (q: Q) => currentLinearSignInSteps(q, paths.secretsDir);
    const snapshot = options?.snapshot ?? {
      previous: fingerprint(await store.run(signedIn)),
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
            query: "query PawsReconnect { viewer { id app organization { id name } } }",
          }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) throw new Error("The new Linear authorization could not be verified.");
        const json = (await response.json()) as {
          errors?: unknown[];
          data?: {
            viewer?: {
              id?: unknown;
              app?: unknown;
              organization?: { id?: unknown; name?: unknown };
            };
          };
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
          if (fingerprint(yield* signedIn(q)) !== previous)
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
          const organizationId = identity.organizationId;
          const workspaceId = yield* linearWorkspaceForOrganizationSteps(q, organizationId);
          const install =
            workspaceId === null ? null : yield* issueSourceInstallSteps(q, workspaceId, "linear");
          if (
            install === null ||
            (install.state === "connected" && install.account?.id !== organizationId)
          )
            throw new Error("This Linear organization is not connected to a Paws workspace.");
          const name = viewer.organization?.name;
          const installation = {
            organizationId,
            organizationName: typeof name === "string" ? name : "",
            appUserId: viewer.id as string,
          };
          const at = (options?.now ?? Date.now)();
          if (install.state !== "connected")
            yield* connectLinearInstallSteps(q, install.id, {
              account: { id: organizationId, name: installation.organizationName },
              userId: null,
              now: grantStartedAtMs,
            });
          const restored = { grantStartedAt: grantStartedAtMs, now: at };
          if (!(yield* restoreIssueSourceInstallSteps(q, install.id, restored)))
            throw new Error("Linear access changed during reconnection. Reconnect again.");
          yield* saveLinearSignInSteps(q, {
            installId: install.id,
            token: input.token,
            installation,
            secrets,
            now: at,
          });
        });
        return true;
      },
    };
  };
}

/* Security: A disconnected install holds no sign-in, so without this nobody could sign in to its workspace again. */
export function* connectLinearInstallSteps(
  q: Q,
  installId: string,
  input: { account: { id: string; name: string }; userId: string | null; now: number },
): Steps<void> {
  const { account, userId, now } = input;
  const stateHash = crypto.randomUUID();
  yield* beginIssueSourceConnectSteps(q, installId, { stateHash, expiresAt: now, userId, now });
  yield* completeIssueSourceConnectSteps(q, installId, { stateHash, account, now });
}

function fingerprint(token: StoredLinearToken | null): string | null {
  return token === null
    ? null
    : createHash("sha256")
        .update(JSON.stringify([token.accessToken, token.refreshToken]))
        .digest("hex");
}
