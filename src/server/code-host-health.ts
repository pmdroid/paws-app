import type { CodeHostFacts, DoctorCheck } from "../doctor";
import { journalCaught } from "../journal";
import type { HostConnection, IssueProviderHealthRow } from "../plugins";
import type { ServerCodeHost } from "./code-host-webhook";

const HEALTH_TIMEOUT_MS = 10_000;

/* Invariant: null without a code host, so Doctor names the missing plugin and shows nothing as broken. */
export async function codeHostChecks(
  codeHost: Pick<ServerCodeHost, "plugin" | "context"> | null,
  scope: { workspaceId: string | null; repositories: readonly string[] },
): Promise<CodeHostFacts | null> {
  if (!codeHost) return null;
  const { definition, label, repositorySetup, texts } = codeHost.plugin;
  return {
    name: definition.name,
    label,
    app: repositorySetup?.text.app ?? null,
    texts: texts.health,
    rows: await hostRows(codeHost, scope),
  };
}

async function hostRows(
  { plugin, context }: Pick<ServerCodeHost, "plugin" | "context">,
  scope: { workspaceId: string | null; repositories: readonly string[] },
): Promise<DoctorCheck[]> {
  const failed = (detail: string): DoctorCheck[] => [
    {
      name: plugin.definition.name,
      label: plugin.label,
      ok: false,
      detail,
      fix: "Connect it on its page in Workspace › Plugins.",
    },
  ];
  const read = async (connection: HostConnection) => {
    // Why: The app from the environment names no repository, the settings do.
    const repositories = connection.repositories.length
      ? connection.repositories
      : scope.repositories;
    const signal = AbortSignal.timeout(HEALTH_TIMEOUT_MS);
    const host = plugin.host(context, { ...connection, repositories });
    return ((await host.health?.({ signal })) ?? []).map(doctorRow);
  };
  try {
    const connections = (await context.connections.list()).filter(
      ({ workspaceId }) => !scope.workspaceId || !workspaceId || workspaceId === scope.workspaceId,
    );
    if (connections.length === 0) return failed(`${plugin.label} is not connected`);
    const rows = (await Promise.all(connections.map(read))).flat();
    // Why: One row for each check. Of several connections the broken one shows.
    return [...new Set(rows.map(({ name }) => name))].map((name) => {
      const same = rows.filter((row) => row.name === name);
      return same.find((row) => !row.ok) ?? same.find((row) => row.note) ?? same[0]!;
    });
  } catch (error) {
    journalCaught(error, "code-host-health.read", null);
    return failed(error instanceof Error ? error.message : String(error));
  }
}

/* Why: A row that passes and still names a fix is advice. */
function doctorRow({ id, label, ok, detail, fix, level }: IssueProviderHealthRow): DoctorCheck {
  const row = { name: id, label, ok, detail: detail ?? (ok ? "ok" : "needs attention") };
  if (ok && level === "warn") return { ...row, warn: true };
  if (ok && level === "note") return { ...row, note: true };
  if (fix === undefined) return row;
  return ok ? { ...row, note: true } : { ...row, fix };
}
