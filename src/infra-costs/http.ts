import { z } from "zod";
import { localRequest, sameToken } from "../settings";
import {
  firstWorkspaceIdSteps,
  listModelPricesSteps,
  listRunnerPricesSteps,
  setModelPriceSteps,
  setRunnerPriceSteps,
  type Db,
} from "../db";
import { isWorkspaceAdmin, type WorkspacePrincipal } from "../workspace";

export const MODEL_PRICES_PATH = "/api/settings/model-prices";
export const RUNNER_PRICES_PATH = "/api/settings/runner-prices";

const priceInput = z.object({
  runnerId: z.string().min(1),
  monthlyUsd: z
    .number()
    .min(0)
    .max(100_000)
    .refine((usd) => Math.round(usd * 100) / 100 === usd)
    .nullable(),
});

export async function handleRunnerPricesRequest(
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
    const runners = await store.run((q) => listRunnerPricesSteps(q, workspaceId));
    return Response.json({
      runners: runners.map(({ runnerId, name, monthlyMicros }) => ({
        runnerId,
        name,
        monthlyUsd: monthlyMicros === null ? null : Number(monthlyMicros) / 1_000_000,
      })),
    });
  }
  if (request.method !== "PUT") return new Response(null, { status: 405 });
  if (
    !localRequest(request, trustedOrigin) ||
    !sameToken(request.headers.get("x-paws-csrf"), csrfToken)
  )
    return Response.json({ error: "Request origin or CSRF token is invalid." }, { status: 403 });
  const parsed = priceInput.safeParse(await request.json().catch(() => null));
  if (!parsed.success)
    return Response.json({ error: "Invalid runnerId or monthlyUsd." }, { status: 400 });
  const { runnerId, monthlyUsd } = parsed.data;
  const saved = await store.transaction((q) =>
    setRunnerPriceSteps(q, {
      workspaceId,
      userId: principal?.userId ?? null,
      runnerId,
      monthlyMicros: monthlyUsd === null ? null : BigInt(Math.round(monthlyUsd * 100)) * 10_000n,
      now: Date.now(),
    }),
  );
  return saved
    ? Response.json({ runnerId, monthlyUsd })
    : Response.json({ error: "Runner not found." }, { status: 404 });
}

const micros = z.int().nonnegative();
const modelPriceInput = z.object({
  agent: z.string().min(1),
  model: z.string().min(1),
  inputMicros: micros,
  cachedReadMicros: micros,
  cachedWriteMicros: micros.nullable().default(null),
  outputMicros: micros,
});

export async function handleModelPricesRequest(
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
  if (request.method === "GET")
    return Response.json(await store.run((q) => listModelPricesSteps(q, workspaceId)));
  if (request.method !== "PUT") return new Response(null, { status: 405 });
  if (
    !localRequest(request, trustedOrigin) ||
    !sameToken(request.headers.get("x-paws-csrf"), csrfToken)
  )
    return Response.json({ error: "Request origin or CSRF token is invalid." }, { status: 403 });
  const parsed = modelPriceInput.safeParse(await request.json().catch(() => null));
  if (!parsed.success)
    return Response.json({ error: "Invalid agent, model, or token prices." }, { status: 400 });
  await store.transaction((q) => setModelPriceSteps(q, { ...parsed.data, workspaceId }));
  return Response.json(parsed.data);
}
