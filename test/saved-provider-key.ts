import { API_KEY_FILE, writeAgentCredentialSteps } from "../src/credentials";
import { addProviderKeyAccountSteps, type Db } from "../src/db";

/* Why: The workspace's key of a provider, as the Agent accounts page leaves it. */
export async function savedProviderKey(
  store: Db,
  secretsDir: string,
  { workspaceId, provider, key }: { workspaceId: string; provider: string; key: string },
) {
  const agent = "opencode";
  const now = Date.now() - 1000;
  const data = Buffer.from(JSON.stringify({ kind: "api_key", agent, key })).toString("base64");
  await store.transaction(function* (q) {
    const owner = { workspaceId, ownerUserId: null };
    const accountId = yield* addProviderKeyAccountSteps(q, {
      ...{ ...owner, agent, provider },
      label: provider,
      now,
    });
    yield* writeAgentCredentialSteps(q, secretsDir, {
      accountId,
      runnerId: null,
      version: 1,
      now,
      blob: JSON.stringify([{ path: API_KEY_FILE, data }]),
      signInMethod: provider,
      auth: "api_key",
    });
  });
}
