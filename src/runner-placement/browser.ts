import { JsonBodyError, jsonResponse, readBoundedJson } from "../webhook-body";
import {
  auditWorkspaceAccessSteps,
  latestModelCatalogSteps,
  runnerFixSlotsSteps,
  runnerTestLaneSteps,
  runnerUsageListSteps,
  setRunnerFixSlotsSteps,
  setRunnerPrioritySteps,
  setRunnerTestCapacitySteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  workspaceRunnerHostSteps,
  type Q,
  type Db,
} from "../db";
import { isWorkspaceAdmin } from "../workspace";
import { journalCaught } from "../journal";
import { z } from "zod";
import { RunnerHealthResultSchema, labelModels } from "../runner-protocol";
import type { WorkspacePrincipal } from "../workspace";

const policyInput = z.strictObject({
  testCapacity: z
    .strictObject({
      cpus: z.number().positive().max(512),
      memoryGb: z.number().positive().max(4096),
    })
    .nullable()
    .optional(),
});
const fixSlotsInput = z.strictObject({
  fixSlots: z.number().int().min(0),
});
const priorityInput = z.strictObject({
  priority: z.number().int().min(0).max(100),
});

const SETTINGS_BODY_ERRORS: Record<JsonBodyError["reason"], string> = {
  type: "Use a JSON request.",
  missing: "Runner settings are required.",
  length: "Runner settings are too large.",
  size: "Runner settings are too large.",
};

/** Why placement ranked the runner first, in the words the runner list shows. */
const PREFERRED_BECAUSE: Record<string, string> = {
  session_restore: "can continue the agent's session",
  extra_usage: "runs on extra usage: no runner with quota was free",
};

export function createRunnerPlacementBrowser(options: { store: Db; now?: () => number }) {
  const { store } = options;
  const now = options.now ?? Date.now;
  function* memberSteps(q: Q, principal: WorkspacePrincipal) {
    const current = yield* workspaceMemberSteps(q, principal.workspaceId, principal.userId);
    if (!workspaceMemberUsable(current)) throw new Error("Workspace access is unavailable.");
    return current;
  }
  /** The runner's label for a model it ran, such as "Opus 5.5 · 1M context". */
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
  async function body(request: Request) {
    return readBoundedJson(request, 4096).catch((error: unknown) => {
      throw error instanceof JsonBodyError ? new Error(SETTINGS_BODY_ERRORS[error.reason]) : error;
    });
  }
  return async function browser(
    request: Request,
    principal: WorkspacePrincipal,
  ): Promise<Response | null> {
    const path = new URL(request.url).pathname;
    const match = /^\/api\/runners\/([0-9A-HJKMNP-TV-Z]{26})\/policy$/.exec(path);
    const fix = /^\/api\/runners\/([0-9A-HJKMNP-TV-Z]{26})\/fix-slots$/.exec(path);
    const priority = /^\/api\/runners\/([0-9A-HJKMNP-TV-Z]{26})\/priority$/.exec(path);
    if (!match && !fix && !priority && path !== "/api/runners/usage") return null;
    try {
      const current = await store.run((q) => memberSteps(q, principal));
      if (path === "/api/runners/usage") {
        if (request.method !== "GET") return jsonResponse({ error: "Use GET." }, 405);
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
        return jsonResponse({ usage });
      }
      if (fix) {
        if (request.method !== "POST") return jsonResponse({ error: "Use POST." }, 405);
        const runnerId = fix[1]!;
        const input = fixSlotsInput.parse(await body(request));
        const saved = await store.transaction(function* (q) {
          const changer = yield* memberSteps(q, principal);
          const host = yield* workspaceRunnerHostSteps(q, runnerId, principal.workspaceId);
          if (
            !host ||
            host.revokedAt !== null ||
            (host.ownerId !== principal.userId && !isWorkspaceAdmin(changer.role))
          )
            throw new Error("Only the host owner or a workspace admin can change fix slots.");
          const { capacity } = (yield* runnerFixSlotsSteps(q, runnerId))!;
          if (input.fixSlots > capacity) return capacity;
          yield* setRunnerFixSlotsSteps(q, runnerId, input.fixSlots);
          yield* auditWorkspaceAccessSteps(q, {
            workspaceId: principal.workspaceId,
            userId: principal.userId,
            action: "runner.fix_slots.updated",
            subject: runnerId,
            now: now(),
          });
          return null;
        });
        if (saved !== null)
          return jsonResponse({ error: `Choose between 0 and ${saved} fix slots.` }, 400);
        return jsonResponse({ ok: true });
      }
      if (priority) {
        if (request.method !== "PUT") return jsonResponse({ error: "Use PUT." }, 405);
        if (!isWorkspaceAdmin(current.role))
          return jsonResponse({ error: "Only a workspace admin can change runner priority." }, 403);
        const runnerId = priority[1]!;
        const input = priorityInput.parse(await body(request));
        const saved = await store.transaction(function* (q) {
          if (!isWorkspaceAdmin((yield* memberSteps(q, principal)).role))
            throw new Error("Only a workspace admin can change runner priority.");
          const host = yield* workspaceRunnerHostSteps(q, runnerId, principal.workspaceId);
          if (!host || host.revokedAt !== null) return false;
          yield* setRunnerPrioritySteps(q, runnerId, input.priority);
          yield* auditWorkspaceAccessSteps(q, {
            workspaceId: principal.workspaceId,
            userId: principal.userId,
            action: "runner.priority",
            subject: runnerId,
            now: now(),
          });
          return true;
        });
        if (!saved) return jsonResponse({ error: "Runner is unavailable." }, 404);
        return jsonResponse({ priority: input.priority });
      }
      const runnerId = match![1]!;
      function* runnerSteps(q: Q) {
        const row = yield* workspaceRunnerHostSteps(q, runnerId, principal.workspaceId);
        if (!row) throw new Error("Runner is unavailable.");
        return row;
      }
      const identity = await store.run(runnerSteps);
      if (request.method === "GET")
        return jsonResponse({
          ownerUserId: identity.ownerId,
          fixSlots: (await store.run((q) => runnerFixSlotsSteps(q, runnerId)))!.fixSlots,
          testLane: await store.run((q) => runnerTestLaneSteps(q, runnerId)),
        });
      if (request.method !== "POST") return jsonResponse({ error: "Use GET or POST." }, 405);
      const { testCapacity } = policyInput.parse(await body(request));
      if (testCapacity !== undefined)
        await store.transaction(function* (q) {
          if (!isWorkspaceAdmin((yield* memberSteps(q, principal)).role))
            throw new Error("Only a workspace admin can change the test capacity.");
          yield* setRunnerTestCapacitySteps(q, runnerId, testCapacity);
          yield* auditWorkspaceAccessSteps(q, {
            workspaceId: principal.workspaceId,
            userId: principal.userId,
            action: "runner.test_capacity.updated",
            subject: runnerId,
            now: now(),
          });
        });
      return jsonResponse({ ok: true });
    } catch (error) {
      journalCaught(error, "browser.createRunnerPlacementBrowser.member", null);
      if (error instanceof z.ZodError || error instanceof SyntaxError)
        return jsonResponse(
          {
            error: fix
              ? "Choose a valid number of fix slots."
              : priority
                ? "Choose a priority from 0 to 100."
                : "Choose a valid setting.",
          },
          400,
        );
      return jsonResponse(
        { error: error instanceof Error ? error.message : "Runner settings are unavailable." },
        403,
      );
    }
  };
}
