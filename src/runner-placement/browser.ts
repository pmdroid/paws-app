import { send, ContractResponseError } from "../http-contract";
import { runnerUsageContract } from "./http-contracts";
import {
  latestModelCatalogSteps,
  runnerUsageListSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type Q,
  type Db,
} from "../db";
import { isWorkspaceAdmin } from "../workspace";
import { journalCaught } from "../journal";
import { RunnerHealthResultSchema, labelModels } from "../runner-protocol";
import type { WorkspacePrincipal } from "../workspace";

const PREFERRED_BECAUSE: Record<string, string> = {
  session_restore: "can continue the agent's session",
  extra_usage: "runs on extra usage: no runner with quota was free",
};

export function createRunnerPlacementBrowser(options: { store: Db }) {
  const { store } = options;
  function* memberSteps(q: Q, principal: WorkspacePrincipal) {
    const current = yield* workspaceMemberSteps(q, principal.workspaceId, principal.userId);
    if (!workspaceMemberUsable(current)) throw new Error("Workspace access is unavailable.");
    return current;
  }
  async function modelLabel(runnerId: string, agent: string | null, model: string | null) {
    if (!model) return null;
    const resultJson = await store.run((q) => latestModelCatalogSteps(q, runnerId, agent ?? ""));
    const parsed = resultJson ? RunnerHealthResultSchema.safeParse(JSON.parse(resultJson)) : null;
    const models = parsed?.success ? (parsed.data.models ?? []) : [];
    const entries = models.some((entry) => entry.id === model)
      ? models
      : [...models, { id: model, name: model }];
    return labelModels(entries).find((entry) => entry.id === model)!.name;
  }
  return async function browser(
    request: Request,
    principal: WorkspacePrincipal,
  ): Promise<Response | null> {
    if (new URL(request.url).pathname !== "/api/runners/usage") return null;
    try {
      const current = await store.run((q) => memberSteps(q, principal));
      if (request.method !== "GET") return send(runnerUsageContract, 405, { error: "Use GET." });
      const all = isWorkspaceAdmin(current.role);
      const host = new URL(request.url).searchParams.get("runner") ?? "";
      const rows = await store.run((q) =>
        runnerUsageListSteps(q, {
          workspaceId: principal.workspaceId,
          all,
          userId: principal.userId,
          runnerId: host,
        }),
      );
      const usage = [];
      for (const row of rows)
        usage.push({
          ...row,
          accountNamed: row.accountNamed === null ? null : row.accountNamed === 1,
          modelLabel: await modelLabel(row.runnerId, row.agent, row.resolvedModel),
          preferredBecause: row.placementReason
            ? (PREFERRED_BECAUSE[row.placementReason] ?? null)
            : null,
        });
      return send(runnerUsageContract, 200, { usage });
    } catch (error) {
      if (error instanceof ContractResponseError) throw error;
      journalCaught(error, "browser.createRunnerPlacementBrowser.member", null);
      return send(runnerUsageContract, 403, {
        error: error instanceof Error ? error.message : "Runner settings are unavailable.",
      });
    }
  };
}
