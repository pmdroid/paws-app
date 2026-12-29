import { journalCaught } from "../core";
import { readyValue } from "../git";
import type { CodeHostContext, CodeHostPlugin } from "../plugins";

/* Invariant: Null when no connection says whether the repository is private. */
export async function repositoryPrivate(
  codeHost: Pick<CodeHostPlugin, "host"> | null,
  context: CodeHostContext,
  repository: string,
): Promise<boolean | null> {
  if (!codeHost) return null;
  const name = repository.toLowerCase();
  try {
    for (const connection of await context.connections.list()) {
      const answer = await codeHost
        .host(context, connection)
        .repositories({ signal: AbortSignal.timeout(10_000) });
      if (answer.state === "refused") continue;
      const found = readyValue(answer).find(({ id }) => id.toLowerCase() === name);
      if (found) return found.private;
    }
  } catch (error) {
    journalCaught(error, "visibility.repositoryPrivate", null, "treating it as unknown");
  }
  return null;
}
