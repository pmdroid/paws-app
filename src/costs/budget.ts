import { z } from "zod";
import {
  costBudgetMonths,
  costBudgetSteps,
  costBudgetsSteps,
  firstWorkspaceIdSteps,
  recordCostBudgetLevelsSteps,
  saveCostBudgetSteps,
  unclassifiedAgentTurnsSteps,
  type Db,
} from "../db";
import { localRequest, sameToken } from "../settings";
import { readBoundedJson } from "../webhook-body";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";
import { readCosts } from "./service";

export const COST_BUDGET_PATH = "/api/settings/cost-budget";
export const COST_BUDGET_JOB = "costs.budget";
export const COST_BUDGET_EVERY_MS = 3_600_000;
const LEVELS = [50, 80, 100];
const MICROS = 1_000_000;

const usd = (micros: number) => `$${(micros / MICROS).toFixed(2)}`;

async function budgetState(db: Db, workspaceId: string, budgetMicros: number, month: string) {
  const from = `${month}-01`;
  const end = new Date(`${from}T00:00:00Z`);
  end.setUTCMonth(end.getUTCMonth() + 1);
  const to = new Date(end.getTime() - 86_400_000).toISOString().slice(0, 10);
  const query = {
    workspaceId,
    from,
    to,
    group: "kind" as const,
    filters: {},
    billing: "paid" as const,
  };
  const paid = (await readCosts(db, query)).total;
  const unclassified = await db.run((q) =>
    unclassifiedAgentTurnsSteps(q, workspaceId, Date.parse(from), end.getTime()),
  );
  const reported = (cost: (typeof paid.agent.costs)[number]) =>
    cost.paidMicros - cost.estimatedMicros;
  const dollars = paid.agent.costs.find((cost) => cost.currency === "USD");
  const spent = (dollars ? reported(dollars) : 0) + paid.runner.micros + paid.vm.micros;
  // Why: A model-price estimate is not a charge, so it makes the total uncertain instead of larger.
  const unknown =
    paid.agent.unreported > 0 ||
    unclassified > 0 ||
    paid.agent.costs.some((cost) => cost.estimatedMicros > 0);
  const other = paid.agent.costs
    .filter((cost) => cost.currency !== "USD" && reported(cost) > 0)
    .map((cost) => `${cost.currency} ${(reported(cost) / MICROS).toFixed(2)}`);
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
  for (const { workspaceId, monthlyMicros } of await db.run(costBudgetsSteps))
    for (const month of costBudgetMonths(now)) {
      const state = await budgetState(db, workspaceId, monthlyMicros, month);
      const levels = await db.transaction((q) =>
        recordCostBudgetLevelsSteps(q, { workspaceId, monthlyMicros, ...state, now }),
      );
      raised.push(...levels.map((level) => ({ workspaceId, month, level })));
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
  const parsed = budgetInput.safeParse(await readBoundedJson(request, 1024).catch(() => null));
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
