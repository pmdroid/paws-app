import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import { TERMINAL_WORK_ITEM_STATES, type PluginKind } from "../core";
import { journalCaught } from "../journal";
import type { Q, Steps } from "./db";
import { githubConnectionSteps } from "./github-oauth";
import { agentsUsingProviderSteps } from "./inference-route";
import { readSettingsByPrefixSteps } from "./settings";
import type { pluginPackage } from "./schema-pg";

export { PLUGIN_PACKAGE_SOURCES } from "./schema-pg";

export type StoredPluginPackage = typeof pluginPackage.$inferSelect;
export type PluginPackageRow = Omit<StoredPluginPackage, "code">;

/* Invariant: Installs and removals take turns, so two packages can't claim one plugin. */
export function* lockPluginPackagesSteps(q: Q) {
  yield* q.exec(
    q.orm
      .select({ lock: sql`pg_advisory_xact_lock(hashtextextended('plugin-packages', 0))` })
      .from(sql`(SELECT 1) AS lock_scope`),
  );
}

export function* pluginPackagesSteps(q: Q) {
  const p = q.t.pluginPackage;
  return yield* q.all(
    q.orm
      .select({
        package: p.package,
        version: p.version,
        kind: p.kind,
        pluginId: p.pluginId,
        source: p.source,
        manifest: p.manifest,
        integrity: p.integrity,
        sha256: p.sha256,
        installedBy: p.installedBy,
        installedAt: p.installedAt,
      })
      .from(p)
      .orderBy(asc(p.package), asc(p.installedAt)),
  );
}

export function* pluginPackageSteps(q: Q, name: string, version: string) {
  const p = q.t.pluginPackage;
  return (
    (yield* q.one(
      q.orm
        .select()
        .from(p)
        .where(and(eq(p.package, name), eq(p.version, version))),
    )) ?? null
  );
}

/* Why: The version that runs or starts next. A stored version before it never writes again. */
export function* newestPluginPackageSteps(q: Q, name: string) {
  const p = q.t.pluginPackage;
  return (
    (yield* q.one(
      q.orm
        .select({ manifest: p.manifest, sha256: p.sha256 })
        .from(p)
        .where(eq(p.package, name))
        .orderBy(desc(p.installedAt))
        .limit(1),
    )) ?? null
  );
}

/* Invariant: One package provides a plugin. Another package with the same ID can't take over its connections and accounts. An extension's ID is unique among all kinds, because a kind doesn't say what it does. */
export function* pluginProvidedByOtherSteps(
  q: Q,
  input: { package: string; kind: PluginKind; pluginId: string },
) {
  const p = q.t.pluginPackage;
  const row = yield* q.one(
    q.orm
      .select({ package: p.package })
      .from(p)
      .where(
        and(
          input.kind === "extension" ? undefined : inArray(p.kind, [input.kind, "extension"]),
          eq(p.pluginId, input.pluginId),
          ne(p.package, input.package),
        ),
      )
      .limit(1),
  );
  return row?.package ?? null;
}

export function* insertPluginPackageSteps(q: Q, row: typeof pluginPackage.$inferInsert) {
  yield* q.exec(q.orm.insert(q.t.pluginPackage).values(row));
}

export function* deletePluginVersionSteps(q: Q, name: string, version: string) {
  const p = q.t.pluginPackage;
  yield* q.exec(q.orm.delete(p).where(and(eq(p.package, name), eq(p.version, version))));
}

export function* deletePluginPackageSteps(q: Q, name: string) {
  const p = q.t.pluginPackage;
  yield* q.exec(q.orm.delete(p).where(eq(p.package, name)));
}

/* Invariant: Runs after a version has started once, and leaves anything installed since then. */
export function* deleteOlderPluginPackagesSteps(q: Q, name: string, installedAt: number) {
  const p = q.t.pluginPackage;
  yield* q.exec(q.orm.delete(p).where(and(eq(p.package, name), lt(p.installedAt, installedAt))));
}

/* Security: The only workspace's admin runs the installation. With more than one, no workspace admin speaks for the others. */
export function* allWorkspacesSteps(q: Q) {
  const w = q.t.workspace;
  return (yield* q.all(q.orm.select({ id: w.id }).from(w))).map(({ id }) => id);
}

export function* onlyWorkspaceSteps(q: Q) {
  const w = q.t.workspace;
  const rows = yield* q.all(q.orm.select({ id: w.id }).from(w).limit(2));
  return rows.length === 1 ? rows[0]!.id : null;
}

export function* liveIssueVmIdsSteps(q: Q, provider: string, workspaceId?: string | null) {
  const v = q.t.issueVm;
  const rows = yield* q.all(
    q.orm
      .select({ id: v.id })
      .from(v)
      .where(
        and(
          eq(v.provider, provider),
          isNull(v.deletedAt),
          workspaceId ? eq(v.workspaceId, workspaceId) : undefined,
        ),
      )
      .orderBy(asc(v.id)),
  );
  return rows.map(({ id }) => id);
}

const CHECKED = "github-issues.v2:";
const checkedRepositories = z.array(z.object({ repository: z.string() }));
const checkedIn = (value: string) => {
  try {
    return checkedRepositories.parse(JSON.parse(value));
  } catch (error) {
    // Why: Without a readable record no repository takes issues.
    journalCaught(error, "pluginPackages.checkedIn", null);
    return [];
  }
};

/* Why: GitHub Issues has no connection of its own. A setting lists the repositories that take issues. One that left the GitHub connection has no switch on the page any more, so it doesn't count. */
function* gitHubIssuesInUseSteps(q: Q): Steps<boolean> {
  for (const [key, value] of yield* readSettingsByPrefixSteps(q, CHECKED)) {
    const connection = yield* githubConnectionSteps(q, key.slice(CHECKED.length));
    const connected = z.array(z.string()).parse(JSON.parse(connection?.repositories ?? "[]"));
    if (checkedIn(value).some(({ repository }) => connected.includes(repository))) return true;
  }
  return false;
}

export function* pluginInUseSteps(q: Q, kind: string, pluginId: string): Steps<boolean> {
  const { issueSourceInstall: s, issueVm: v } = q.t;
  const { workspaceGithubConnection: g } = q.t;
  // Why: An export can always be removed. Nothing is exported until it is installed again.
  if (kind === "language" || kind === "connected-app" || kind === "exporter") return false;
  if (kind === "model-catalog") return false;
  if (kind === "issue-provider" && pluginId === "github-issues")
    return yield* gitHubIssuesInUseSteps(q);
  if (kind === "issue-provider")
    return (
      (yield* q.one(
        q.orm
          .select({ id: s.id })
          .from(s)
          .where(and(eq(s.source, pluginId), ne(s.state, "disconnected")))
          .limit(1),
      )) !== undefined
    );
  if (kind === "code-host")
    return (
      (yield* q.one(
        q.orm
          .select({ id: g.workspaceId })
          .from(g)
          .where(and(isNotNull(g.secretId), isNotNull(g.installationId)))
          .limit(1),
      )) !== undefined
    );
  if (kind === "vm-provider")
    return (
      (yield* q.one(
        q.orm
          .select({ id: v.id })
          .from(v)
          .where(and(eq(v.provider, pluginId), isNull(v.deletedAt)))
          .limit(1),
      )) !== undefined
    );
  if (kind === "extension") {
    const { workItem: w, workItemRepository: b, closeoutPolicySummary: c } = q.t;
    return (
      (yield* q.one(
        q.orm
          .select({ id: w.id })
          .from(w)
          .leftJoin(b, eq(b.itemId, w.id))
          .leftJoin(c, eq(c.repository, sql`lower(${b.owner} || '/' || ${b.repo})`))
          .where(
            and(
              notInArray(w.state, [...TERMINAL_WORK_ITEM_STATES, "failed"]),
              sql`${c.summary}->'stages' @> jsonb_build_array(${pluginId}::text)`,
            ),
          )
          .limit(1),
      )) !== undefined
    );
  }
  if (kind === "inference-provider") {
    if ((yield* agentsUsingProviderSteps(q, pluginId)).length) return true;
    for (const [agent] of q.agentProviders?.() ?? [])
      for (const { id, provider } of q.signIns?.(agent) ?? [])
        if (provider === pluginId && (yield* planAccountSteps(q, agent, id))) return true;
    return false;
  }
  return yield* planAccountSteps(q, pluginId);
}

/* Why: A provider's key belongs to every agent that takes that provider, so it keeps none of them. */
function* planAccountSteps(q: Q, agent: string, signIn?: string): Steps<boolean> {
  const a = q.t.agentAccount;
  return (
    (yield* q.one(
      q.orm
        .select({ id: a.id })
        .from(a)
        .where(
          and(
            eq(a.agent, agent),
            signIn === undefined
              ? undefined
              : or(eq(a.signInMethod, signIn), isNull(a.signInMethod)),
            isNull(a.removedAt),
            sql`${a.auth} IS DISTINCT FROM 'api_key'`,
          ),
        )
        .limit(1),
    )) !== undefined
  );
}

/* Why: The source that a connection's stored events belong to, or null once it is disconnected. */
export function* connectedIssueSourceSteps(q: Q, instance: string): Steps<string | null> {
  const s = q.t.issueSourceInstall;
  const row = yield* q.one(
    q.orm
      .select({ source: s.source })
      .from(s)
      .where(and(eq(s.instance, instance), eq(s.state, "connected")))
      .limit(1),
  );
  if (row !== undefined) return row.source;
  // Why: GitHub Issues stores no connection, and the ID of one is a digest, so only its beginning tells.
  const github =
    /^github-issues-[0-9a-f]{32}$/.test(instance) &&
    (yield* pluginInUseSteps(q, "issue-provider", "github-issues"));
  return github ? "github-issues" : null;
}
