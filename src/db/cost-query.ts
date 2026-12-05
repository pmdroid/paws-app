import { and, desc, eq, inArray, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Q } from "./db";

export const COST_GROUPS = [
  "day",
  "member",
  "project",
  "repository",
  "account",
  "agent",
  "model",
  "runner",
  "item",
  "kind",
] as const;
export const COST_FILTERS = [
  "member",
  "project",
  "repository",
  "account",
  "agent",
  "runner",
  "item",
  "kind",
] as const;
export const COST_KINDS = ["agent", "runner", "vm", "unused runner time"] as const;
export const COST_BILLING = ["all", "paid"] as const;
export const PAID_BILLING = ["extra_usage", "pay_per_use"] as const;

type Group = (typeof COST_GROUPS)[number];
export type CostQuery = {
  workspaceId: string;
  from: string;
  to: string;
  group: Group;
  filters: Partial<Record<Exclude<(typeof COST_FILTERS)[number], "item">, string>>;
  itemIds?: readonly string[];
  projects?: string[];
  excludeSystem?: boolean;
  /** `paid` keeps only agent usage billed per use; infra costs ignore it. Default `all`. */
  billing?: (typeof COST_BILLING)[number];
};

export type CostDimensions = Record<Group, SQLWrapper>;

export function costConditions(query: CostQuery, dimensions: CostDimensions): (SQL | undefined)[] {
  return [
    ...COST_FILTERS.map((filter) => {
      if (filter === "item")
        return query.itemIds === undefined ? undefined : inArray(dimensions.item, query.itemIds);
      const value = query.filters[filter];
      return value === undefined ? undefined : sql`${dimensions[filter]} = ${value}`;
    }),
    query.projects === undefined ? undefined : inArray(dimensions.project, query.projects),
  ];
}

export const noCostDimension = sql`null::text`;

export function costItemKey(identifier: SQLWrapper, itemId: SQLWrapper) {
  return sql`coalesce(nullif(btrim(${identifier}), ''), ${itemId})`;
}

export function costItemLabel(q: Q) {
  const { workItem } = q.t;
  const latest = alias(workItem, "latest_cost_item");
  return sql`(${q.orm
    .select({ title: latest.title })
    .from(latest)
    .where(
      and(
        eq(latest.linearIssueId, workItem.linearIssueId),
        eq(
          costItemKey(latest.linearIdentifier, latest.id),
          costItemKey(workItem.linearIdentifier, workItem.id),
        ),
      ),
    )
    .orderBy(desc(latest.createdAt), desc(latest.id))
    .limit(1)})`;
}

export function costSum(column: SQLWrapper) {
  return sql`sum(${column})`.mapWith(Number);
}

export function costGrouping(key: SQLWrapper, secondary: SQLWrapper, label: SQLWrapper) {
  return {
    selection: {
      key: sql<string | null>`${key}`,
      label: sql<string | null>`min(${label})`,
      total: sql`grouping(${key})`.mapWith(Boolean),
    },
    sets: sql`grouping sets ((${key}, ${secondary}), (${secondary}))`,
  };
}
