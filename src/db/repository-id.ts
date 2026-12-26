import { sql, type AnyColumn, type SQL } from "drizzle-orm";

// Invariant: The same text as `repositoryIdOf` in core. A local ID has an empty `repo` and no slash.
export const repositoryIdSql = (binding: {
  owner: AnyColumn;
  repo: AnyColumn;
}): SQL<string | null> =>
  sql<string | null>`rtrim(${binding.owner} || '/' || ${binding.repo}, '/')`;
