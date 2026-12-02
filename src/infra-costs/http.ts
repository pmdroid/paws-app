import { listRunnerPricesSteps, setRunnerPriceSteps, type Db } from "../db";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";

export const RUNNER_PRICES_PATH = "/api/settings/runner-prices";

export async function handleRunnerPricesRequest(
  request: Request,
  store: Db,
  principal: WorkspacePrincipal,
) {
  if (!isWorkspaceAdmin(principal.role)) {
    return Response.json({ error: "Workspace administration is required." }, { status: 403 });
  }
  if (request.method === "GET") {
    const runners = await store.run((q) => listRunnerPricesSteps(q, principal.workspaceId));
    return Response.json({
      runners: runners.map(({ runnerId, name, monthlyMicros }) => ({
        runnerId,
        name,
        monthlyUsd: monthlyMicros === null ? null : Number(monthlyMicros) / 1_000_000,
      })),
    });
  }
  if (request.method !== "PUT") return new Response(null, { status: 405 });
  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || !("runnerId" in body) || !("monthlyUsd" in body)) {
    return Response.json({ error: "Provide runnerId and monthlyUsd." }, { status: 400 });
  }
  const { runnerId, monthlyUsd } = body;
  if (
    typeof runnerId !== "string" ||
    runnerId.length === 0 ||
    (monthlyUsd !== null &&
      (typeof monthlyUsd !== "number" ||
        monthlyUsd < 0 ||
        monthlyUsd > 100_000 ||
        Math.round(monthlyUsd * 100) / 100 !== monthlyUsd))
  ) {
    return Response.json({ error: "Invalid runnerId or monthlyUsd." }, { status: 400 });
  }
  const saved = await store.transaction((q) =>
    setRunnerPriceSteps(q, {
      workspaceId: principal.workspaceId,
      userId: principal.userId,
      runnerId,
      monthlyMicros: monthlyUsd === null ? null : BigInt(Math.round(monthlyUsd * 100)) * 10_000n,
      now: Date.now(),
    }),
  );
  return saved
    ? Response.json({ runnerId, monthlyUsd })
    : Response.json({ error: "Runner not found." }, { status: 404 });
}
