import { journalCaught } from "../core";
import { readyValue } from "../git";
import type { CodeHostContext, CodeHostPlugin, HostConnection, HostRepository } from "../plugins";

/* Invariant: Null when no connection says whether the repository is private. */
export async function repositoryPrivate(
  codeHost: Pick<CodeHostPlugin, "host"> | null,
  context: CodeHostContext,
  repository: string,
): Promise<boolean | null> {
  if (!codeHost) return null;
  const name = repository.toLowerCase();
  const unknown = (error: unknown) => {
    journalCaught(error, "visibility.repositoryPrivate", null, "treating it as unknown");
    return [];
  };
  for (const connection of await context.connections.list().catch(unknown)) {
    const listed = await listRepositories(codeHost, context, connection).catch(unknown);
    const found = listed.find(({ id }) => id.toLowerCase() === name);
    if (found) return found.private;
  }
  return null;
}

async function listRepositories(
  codeHost: Pick<CodeHostPlugin, "host">,
  context: CodeHostContext,
  connection: HostConnection,
): Promise<readonly HostRepository[]> {
  const call = { signal: AbortSignal.timeout(10_000) };
  return readyValue(await codeHost.host(context, connection).repositories(call));
}
