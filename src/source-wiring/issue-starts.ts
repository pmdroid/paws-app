import {
  commitDashboardStartSteps,
  issueSourceInstallSteps,
  openIssueKeySteps,
  type Db,
  type IssueSourceInstallRecord,
  type Q,
} from "../db";
import { dashboardIssuePath } from "../dashboard-links";
import { journalCaught } from "../journal";
import {
  pluginAddress,
  type IssueProvider,
  type IssueSessionStart,
  type IssueSource,
} from "../plugins";

export type IssueStartTracker = { source: string; label: string; hint: string; example: string };
export type IssueStart =
  | { refused: string }
  | { existing: string }
  | { id: string; url: string | null; label: string };

type ActiveSource = {
  install: { id: string; instance: string; connectedAt: number | null };
  provider: Pick<IssueProvider, "connection" | "projects">;
};

type Connected = {
  current: ActiveSource;
  row: IssueSourceInstallRecord;
  accountId: string;
};

/* Why: Starting work on a tracker's issue from the dashboard, for every connected source that can. */
export function createIssueStarts(options: {
  store: Db;
  sources: readonly IssueSource[];
  active: (workspaceId: string, source: string) => ActiveSource | null;
  drain: () => Promise<unknown>;
  now: () => number;
}) {
  const { store, active } = options;
  const starting = options.sources.flatMap((source) =>
    source.sessionStart ? [{ source, start: source.sessionStart }] : [],
  );

  async function connected(
    workspaceId: string,
    name: string,
  ): Promise<{ reason: string | null } | Connected> {
    const current = active(workspaceId, name);
    if (current === null) return { reason: null };
    const connection = await current.provider.connection();
    if (!connection.connected) return { reason: connection.reason };
    const row = await store.run((q) => issueSourceInstallSteps(q, workspaceId, name));
    if (
      !row?.account ||
      row.id !== current.install.id ||
      row.connectedAt !== current.install.connectedAt ||
      row.state !== "connected" ||
      row.revokedAt !== null
    )
      return { reason: null };
    return { current, row, accountId: row.account.id };
  }

  async function startSession(
    workspaceId: string,
    source: IssueSource,
    start: IssueSessionStart,
    { current, row, accountId }: Connected,
    target: Parameters<IssueSessionStart["start"]>[1],
    url: string,
    signal: AbortSignal | undefined,
  ) {
    const { name } = source.definition;
    const changed = () => new Error(`The ${source.label} installation changed.`);
    const assertCurrent = function* (q: Q, lock: boolean) {
      const latest = yield* issueSourceInstallSteps(q, workspaceId, name, lock);
      if (
        !latest ||
        latest.id !== row.id ||
        latest.state !== "connected" ||
        latest.revokedAt !== null ||
        latest.connectedAt !== row.connectedAt ||
        latest.account?.id !== accountId
      )
        throw changed();
    };
    const started = await start.start(
      workspaceId,
      target,
      url,
      signal,
      async (id) => {
        if (id !== accountId || active(workspaceId, name) !== current) throw changed();
        await store.run((q) => assertCurrent(q, false));
      },
      (session, eventId) =>
        store.transaction(function* (q) {
          yield* assertCurrent(q, true);
          return yield* commitDashboardStartSteps(
            q,
            {
              instance: current.install.instance,
              eventId,
              event: "start_requested",
              externalId: session.issueId,
              key: session.key,
              actorId: session.actorId,
              occurredAtMs: session.createdAtMs,
            },
            options.now(),
          );
        }),
    );
    void options
      .drain()
      .catch((error: unknown) => journalCaught(error, "issueStarts.start.drain", null));
    // Security: Only a link to a site that the plugin names is ever offered.
    return {
      id: started.id,
      url: pluginAddress(started.url, source.definition.hosts),
      label: source.label,
    };
  }

  return {
    async discoverProjects(
      workspaceId: string,
      source: string | null,
      cursor: string | null,
      signal: AbortSignal,
    ) {
      const eligible = options.sources.filter(
        ({ definition }) =>
          (!source || source === definition.name) &&
          active(workspaceId, definition.name)?.provider.projects,
      );
      for (const { definition, label } of eligible) {
        const connection = await connected(workspaceId, definition.name);
        if (!("accountId" in connection)) continue;
        const { current, row, accountId } = connection;
        if (!current.provider.projects || row.connectedAt === null) continue;
        const page = await current.provider.projects(cursor, { signal });
        if (active(workspaceId, definition.name) !== current)
          throw new Error("Tracker installation changed.");
        return {
          ...page,
          source: definition.name,
          label,
          installId: row.id,
          connectedAt: row.connectedAt,
          accountId,
        };
      }
      return null;
    },
    async trackers(workspaceId: string): Promise<IssueStartTracker[]> {
      const offered: IssueStartTracker[] = [];
      for (const { source, start } of starting)
        if ("accountId" in (await connected(workspaceId, source.definition.name)))
          offered.push({
            source: source.definition.name,
            label: source.label,
            hint: start.hint,
            example: start.example,
          });
      return offered;
    },

    async start(
      workspaceId: string,
      input: { source: string; target: string },
      url: string,
      signal?: AbortSignal,
    ): Promise<IssueStart> {
      const found = starting.find(({ source }) => source.definition.name === input.source);
      if (found === undefined) return { refused: "This tracker can't start work from here." };
      const { source, start } = found;
      const target = start.target(input.target);
      if ("refused" in target) return target;
      const connection = await connected(workspaceId, input.source);
      if (!("accountId" in connection))
        return {
          refused: `${source.label} is not connected. ${connection.reason ?? "Connect it in Settings, then try again."}`,
        };
      if (target.kind === "issue") {
        const { instance } = connection.current.install;
        const key = await store.run((q) =>
          openIssueKeySteps(q, { workspaceId, instance, issue: target.id }),
        );
        if (key !== null) return { existing: dashboardIssuePath(key) };
      }
      return startSession(workspaceId, source, start, connection, target, url, signal);
    },
  };
}
