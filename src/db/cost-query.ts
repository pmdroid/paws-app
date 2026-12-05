import { inArray, sql, type SQL, type SQLWrapper } from "drizzle-orm";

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

type Group = (typeof COST_GROUPS)[number];
export type CostQuery = {
  workspaceId: string;
  from: string;
  to: string;
  group: Group;
  filters: Partial<Record<Exclude<(typeof COST_FILTERS)[number], "item">, string>>;
  itemIds?: readonly string[];
  projects?: string[];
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

export function costSum(column: SQLWrapper) {
  return sql`sum(${column})`.mapWith(Number);
}

export function costGrouping(key: SQLWrapper, secondary: SQLWrapper) {
  return {
    selection: {
      key: sql<string | null>`${key}`,
      total: sql`grouping(${key})`.mapWith(Boolean),
    },
    sets: sql`grouping sets ((${key}, ${secondary}), (${secondary}))`,
  };
}
