import {
  COST_BILLING,
  COST_FILTERS,
  COST_GROUPS,
  COST_KINDS,
  itemIdsWithLinearIdentifierSteps,
  type Db,
} from "../db";
import { RUNNER_CODING_AGENTS } from "../runner-protocol";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { readCosts } from "./service";

const DAY_MS = 86_400_000;

function utcDay(ms: number) {
  return new Date(ms).toISOString().slice(0, 10);
}

function parseDay(value: string) {
  const ms = Date.parse(value);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(ms) &&
    !value.startsWith("0000") &&
    utcDay(ms) === value
    ? ms
    : null;
}

function parseQuery(params: URLSearchParams, workspaceId: string, now: number) {
  const group = COST_GROUPS.find((value) => value === (params.get("group") ?? "day"));
  const to = params.get("to") ?? utcDay(now);
  const end = parseDay(to);
  const billing = COST_BILLING.find((value) => value === (params.get("billing") ?? "all"));
  if (group === undefined || billing === undefined || end === null) return null;
  const from = params.get("from") ?? utcDay(end - 29 * DAY_MS);
  const start = parseDay(from);
  if (start === null || start > end || end - start >= 400 * DAY_MS) return null;

  const parsedFilters: Partial<Record<(typeof COST_FILTERS)[number], string>> = {};
  for (const [key, value] of params) {
    const filter = COST_FILTERS.find((name) => name === key);
    if (filter === undefined) {
      if (!["from", "to", "group", "billing", "workspaceId"].includes(key)) return null;
      continue;
    }
    if (!value.trim() || parsedFilters[filter] !== undefined) return null;
    if (filter === "kind" && !COST_KINDS.some((kind) => kind === value)) return null;
    if (filter === "agent" && !RUNNER_CODING_AGENTS.some((agent) => agent === value)) return null;
    parsedFilters[filter] = value;
  }
  const { item, ...filters } = parsedFilters;
  if (params.getAll("billing").length > 1) return null;
  return { workspaceId, group, from, to, billing, filters, item };
}

export function createCostsHandler(db: Db, now = Date.now) {
  return async (request: Request, principal?: WorkspacePrincipal) => {
    if (principal === undefined)
      return Response.json({ error: "Sign in to Paws." }, { status: 401 });
    const admin = isWorkspaceAdmin(principal.role);
    if (request.method !== "GET")
      return Response.json({ error: "Method not allowed." }, { status: 405 });
    const parsed = parseQuery(new URL(request.url).searchParams, principal.workspaceId, now());
    if (parsed === null) return Response.json({ error: "Invalid costs query." }, { status: 400 });
    const { item, ...query } = parsed;
    if (!admin && ["member", "account", "runner"].includes(query.group))
      return Response.json({ error: "Workspace admin required." }, { status: 403 });
    let itemIds: string[] | undefined;
    if (item !== undefined) {
      const matches = await db.run((q) => itemIdsWithLinearIdentifierSteps(q, item));
      itemIds = matches.length > 0 ? matches : [item];
    }
    const result = await readCosts(db, { ...query, itemIds }, admin ? undefined : principal.userId);
    return Response.json(
      { from: query.from, to: query.to, group: query.group, billing: query.billing, ...result },
      { headers: { "cache-control": "no-store" } },
    );
  };
}
