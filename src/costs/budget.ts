import { z } from "zod";
import {
  costBudgetSteps,
  costBudgetsSteps,
  firstWorkspaceIdSteps,
  recordCostBudgetLevelsSteps,
  saveCostBudgetSteps,
  type Db,
} from "../db";
import { localRequest, sameToken } from "../settings";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { readCosts } from "./service";

export const COST_BUDGET_PATH = "/api/settings/cost-budget";
export const COST_BUDGET_JOB = "costs.budget";
export const COST_BUDGET_EVERY_MS = 3_600_000;
const LEVELS = [50, 80, 100];
const MICROS = 1_000_000;

export const costMonth = (now: number) => new Date(now).toISOString().slice(0, 7);
const usd = (micros: number) => `$${(micros / MICROS).toFixed(2)}`;

async function budgetState(db: Db, workspaceId: string, budgetMicros: number, now: number) {
  const month = costMonth(now);
  const query = {
    workspaceId,
    from: `${month}-01`,
    to: new Date(now).toISOString().slice(0, 10),
    group: "kind" as const,
    filters: {},
  };
  const paid = (await readCosts(db, { ...query, billing: "paid" })).total;
  const all = (await readCosts(db, { ...query, billing: "all" })).total;
  const spent =
    (paid.agent.costs.find((cost) => cost.currency === "USD")?.paidMicros ?? 0) +
    paid.runner.micros +
    paid.vm.micros;
  const unknown =
    paid.agent.unreported > 0 || all.agent.costs.some((cost) => cost.unknownMicros > 0);
  const other = paid.agent.costs
    .filter((cost) => cost.currency !== "USD" && cost.paidMicros > 0)
    .map((cost) => `${cost.currency} ${(cost.paidMicros / MICROS).toFixed(2)}`);
  const detail = [
    `Paid costs in ${month} (UTC) are ${unknown ? "at least " : ""}${usd(spent)} of the ${usd(budgetMicros)} monthly budget.`,
    unknown ? "Some costs are unknown and not counted." : "",
    other.length ? `Not converted or counted: ${other.join(", ")}.` : "",
    "Paws keeps working; change the budget in Settings › Costs.",
  ]
    .filter(Boolean)
    .join(" ");
  const reached = LEVELS.filter((level) => spent * 100 >= level * budgetMicros);
  return { month, reached, detail };
}

export async function checkCostBudgets(db: Db, now = Date.now()) {
  const raised: { workspaceId: string; month: string; level: number }[] = [];
  for (const { workspaceId, monthlyMicros } of await db.run(costBudgetsSteps)) {
    const state = await budgetState(db, workspaceId, monthlyMicros, now);
    const levels = await db.transaction((q) =>
      recordCostBudgetLevelsSteps(q, { workspaceId, ...state, now }),
    );
    raised.push(...levels.map((level) => ({ workspaceId, month: state.month, level })));
  }
  return raised;
}

const budgetInput = z.object({
  monthlyUsd: z
    .number()
    .positive()
    .max(10_000_000)
    .refine((value) => Math.round(value * 100) / 100 === value)
    .nullable(),
});

export async function handleCostBudgetRequest(
  request: Request,
  store: Db,
  principal: WorkspacePrincipal | undefined,
  csrfToken: string,
  trustedOrigin?: string,
) {
  if (principal ? !isWorkspaceAdmin(principal.role) : !localRequest(request, trustedOrigin))
    return Response.json({ error: "Workspace administration is required." }, { status: 403 });
  const workspaceId = principal?.workspaceId ?? (await store.run(firstWorkspaceIdSteps));
  if (!workspaceId) return Response.json({ error: "Set up a workspace first." }, { status: 404 });
  if (request.method === "GET") {
    const micros = await store.run((q) => costBudgetSteps(q, workspaceId));
    return Response.json({ monthlyUsd: micros === null ? null : micros / MICROS });
  }
  if (request.method !== "PUT") return new Response(null, { status: 405 });
  if (
    !localRequest(request, trustedOrigin) ||
    !sameToken(request.headers.get("x-paws-csrf"), csrfToken)
  )
    return Response.json({ error: "Request origin or CSRF token is invalid." }, { status: 403 });
  const parsed = budgetInput.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Invalid monthlyUsd." }, { status: 400 });
  const { monthlyUsd } = parsed.data;
  await store.run((q) =>
    saveCostBudgetSteps(q, {
      workspaceId,
      monthlyMicros: monthlyUsd === null ? null : Math.round(monthlyUsd * 100) * 10_000,
      updatedBy: principal?.userId ?? null,
      now: Date.now(),
    }),
  );
  return Response.json({ monthlyUsd });
}
