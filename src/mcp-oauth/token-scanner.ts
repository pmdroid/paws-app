import {
  auditWorkspaceAccessSteps,
  liveMcpGrantsForTokensSteps,
  MCP_TOKEN_LOOKUP_LIMIT,
  revokeMcpGrantSteps,
  type Db,
} from "../db";
import { pawsTokensIn, secretHash } from "./tokens";

const EXPOSED_REASON = "token_exposed";
const EXPOSED_ACTION = "mcp.connection.token_exposed";

export async function revokeTokensInText(store: Db, text: string, now: number): Promise<boolean> {
  const tokens = pawsTokensIn(text);
  if (tokens.length === 0) return false;
  const hashes = tokens.slice(0, MCP_TOKEN_LOOKUP_LIMIT).map(secretHash);
  const owners = await store.run((q) => liveMcpGrantsForTokensSteps(q, hashes, now));
  if (owners.length === 0) return true;
  await store.transaction(function* (q) {
    for (const owner of owners) {
      const revoked = yield* revokeMcpGrantSteps(q, { ...owner, now, reason: EXPOSED_REASON });
      if (revoked)
        yield* auditWorkspaceAccessSteps(q, {
          workspaceId: owner.workspaceId,
          userId: null,
          action: EXPOSED_ACTION,
          subject: owner.grantId,
          now,
        });
    }
  });
  return true;
}
