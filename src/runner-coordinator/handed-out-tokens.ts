import { join } from "node:path";
import { z } from "zod";
import { readSecretFile, removeSecret } from "../credentials";
import { journal, journalCaught } from "../journal";

/* Why: An earlier Paws gave each turn's runner a GitHub token and listed the live ones here. They are
 * revoked once, and the list goes even if GitHub refuses, because no token outlives an hour.
 */
export async function revokeHandedOutTokens(
  root: string,
  revoke: (token: string) => Promise<void>,
): Promise<void> {
  const path = join(root, "agent-read-tokens.json");
  try {
    const listed = readSecretFile(path);
    if (listed === null) return;
    try {
      const tokens = z.array(z.string()).parse(JSON.parse(listed));
      const results = await Promise.allSettled(tokens.map(async (token) => revoke(token)));
      const failed = results.filter(({ status }) => status === "rejected").length;
      const revoked = tokens.length - failed;
      if (tokens.length)
        journal(`agent-read revoked=${revoked} failed=${failed} from an earlier Paws`);
    } finally {
      await removeSecret(path);
    }
  } catch (error) {
    journalCaught(error, "runner-coordinator.revokeHandedOutTokens", null);
  }
}
