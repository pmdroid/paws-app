import { COST_FILTERS, COST_GROUPS, COST_KINDS, type CostQuery, type Db } from "../db";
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

function parseQuery(params: URLSearchParams, workspaceId: string, now: number): CostQuery | null {
  const group = COST_GROUPS.find((value) => value === (params.get("group") ?? "day"));
  const to = params.get("to") ?? utcDay(now);
  const end = parseDay(to);
  if (group === undefined || end === null) return null;
  const from = params.get("from") ?? utcDay(end - 29 * DAY_MS);
  const start = parseDay(from);
  if (start === null || start > end || end - start >= 400 * DAY_MS) return null;

  const filters: CostQuery["filters"] = {};
  for (const [key, value] of params) {
    const filter = COST_FILTERS.find((name) => name === key);
    if (filter === undefined) {
      if (!["from", "to", "group", "workspaceId"].includes(key)) return null;
      continue;
    }
    if (!value.trim() || filters[filter] !== undefined) return null;
    if (filter === "kind" && !COST_KINDS.some((kind) => kind === value)) return null;
    if (filter === "agent" && !RUNNER_CODING_AGENTS.some((agent) => agent === value)) return null;
    filters[filter] = value;
  }
  return { workspaceId, group, from, to, filters };
}

export function createCostsHandler(db: Db, now = Date.now) {
  return async (request: Request, principal?: WorkspacePrincipal) => {
    if (principal === undefined)
      return Response.json({ error: "Sign in to Paws." }, { status: 401 });
    const admin = isWorkspaceAdmin(principal.role);
    if (request.method !== "GET")
      return Response.json({ error: "Method not allowed." }, { status: 405 });
    const query = parseQuery(new URL(request.url).searchParams, principal.workspaceId, now());
    if (query === null) return Response.json({ error: "Invalid costs query." }, { status: 400 });
    if (!admin && ["member", "account", "runner"].includes(query.group))
      return Response.json({ error: "Workspace admin required." }, { status: 403 });
    const result = await readCosts(db, query, admin ? undefined : principal.userId);
    return Response.json(
      { from: query.from, to: query.to, group: query.group, ...result },
      { headers: { "cache-control": "no-store" } },
    );
  };
}
