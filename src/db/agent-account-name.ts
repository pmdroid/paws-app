import { eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { Q, Steps } from "./db";

export const memberNameSql = ({ name, email }: { name: SQLWrapper; email: SQLWrapper }) =>
  sql<string>`coalesce(nullif(btrim(${name}), ''), ${email})`;

/* Why: A member has one sign-in per agent, so an account needs no name of its own. Its member and, on a key, the provider tell it apart. */
function accountHolderSql(q: Q): SQL<string> {
  const { agentAccount: a, workspaceUser: u } = q.t;
  const member = q.orm
    .select({ name: memberNameSql(u) })
    .from(u)
    .where(eq(u.id, a.ownerUserId));
  return sql<string>`concat_ws(' · ', case when ${a.ownerUserId} is null then 'Workspace' else (${member}) end, case when ${a.auth} = 'api_key' then ${a.label} end)`;
}

export function agentAccountNameSql(q: Q): SQL<string | null> {
  const { agentAccount: a } = q.t;
  const names = [...(q.agentProviders?.() ?? [])].map(
    ([id, { label }]) => sql`when ${a.agent} = ${id} then ${label}`,
  );
  const name = names.length
    ? sql`case ${sql.join(names, sql` `)} else ${a.agent} end`
    : sql`${a.agent}`;
  return sql<
    string | null
  >`case when ${a.id} is not null then concat_ws(' · ', ${name}, nullif(${accountHolderSql(q)}, '')) end`;
}

export function* agentAccountNameSteps(q: Q, accountId: string): Steps<string | null> {
  const { agentAccount: a } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ name: agentAccountNameSql(q) })
      .from(a)
      .where(eq(a.id, accountId)),
  );
  return row?.name ?? null;
}

export function* agentAccountHoldersSteps(q: Q, workspaceId: string): Steps<Map<string, string>> {
  const { agentAccount: a } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: a.id, holder: accountHolderSql(q) })
      .from(a)
      .where(eq(a.workspaceId, workspaceId)),
  );
  return new Map(rows.map(({ id, holder }) => [id, holder]));
}
