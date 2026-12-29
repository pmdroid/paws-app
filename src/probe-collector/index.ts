import { ContractBodyError, readBody, send } from "../http-contract";
import { StartSchema, requestSchema, collectContract } from "./http-contracts";
export { collectContract, HTTP_CONTRACTS } from "./http-contracts";
export type { Collection } from "./collect";
import type { z } from "zod";
import {
  enqueueJobSteps,
  getJobSteps,
  emitJobReady,
  readSettingSteps,
  updateSettingSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  memberRepositoriesSteps,
  type Q,
  type Steps,
} from "../db";
import { helperReady, type HelperHost } from "../helper-models";
import { localRequest, sameToken } from "../settings";
import { isWorkspaceAdmin } from "../workspace";
import { retryRacedWrite, saveAndStartWorkSteps } from "../work-start";
import { collectProbes, probeBrief, type Collection, type CollectOptions } from "./collect";
import { DEFAULT_SINCE_DAYS } from "./sources";

export const PROBE_COLLECT_JOB = "probes.collect";
type Start = z.infer<typeof StartSchema>;

type Located = Pick<CollectOptions, "codeHost" | "networkGit" | "repository">;
type Saved = { jobId: number; collection?: Collection };
const key = (input: Start) =>
  JSON.stringify([PROBE_COLLECT_JOB, input.workspaceId, input.repository.toLowerCase()]);
const saved = (raw: string | null): Saved | null => (raw ? JSON.parse(raw) : null);
export function* probeCollectionAllowedSteps(
  q: Q,
  input: { workspaceId: string; userId: string; repository?: string },
): Steps<boolean> {
  const member = yield* workspaceMemberSteps(q, input.workspaceId, input.userId);
  if (!workspaceMemberUsable(member) || !isWorkspaceAdmin(member.role)) return false;
  const name = input.repository?.toLowerCase();
  if (name === undefined) return true;
  const repositories = yield* memberRepositoriesSteps(q, input.workspaceId, input.userId);
  return repositories.some((repository) => repository.toLowerCase() === name);
}

export function createProbeCollection(
  options: HelperHost & {
    pawsRoot: string;
    locate: (repository: string) => Located | null;
  },
) {
  const { store } = options;
  return {
    async start(input: unknown): Promise<{ status: number; body: unknown }> {
      const parsed = requestSchema.safeParse(input);
      if (!parsed.success)
        return { status: 400, body: { error: "Name a repository as owner/repo." } };
      const { action, id, keep, ...actor } = parsed.data;
      const { repository, workspaceId } = actor;
      const message = "Collecting rules. Choose Show saved to check again.";
      const denied = {
        status: 403,
        body: { error: "A workspace admin with repository access is required." },
      };
      if (!(await store.run((q) => probeCollectionAllowedSteps(q, actor)))) return denied;
      if (action === "collect" && !(await helperReady(store, workspaceId)))
        return {
          status: 409,
          body: {
            error:
              "Suggesting rules needs background helpers. Set them up under Workspace › Background helpers.",
          },
        };
      const reply = await retryRacedWrite<{ status: number; body: unknown }>(store, function* (q) {
        if (!(yield* probeCollectionAllowedSteps(q, actor))) return denied;
        const state = saved(yield* readSettingSteps(q, key(actor)));
        const collection = state?.collection;
        if (action === "keep") {
          if (!collection || collection.id !== id || !keep)
            return { status: 409, body: { error: "Reload the saved suggestions." } };
          const rules = collection.candidates.filter((rule) => keep.includes(rule.id));
          if (rules.length !== new Set(keep).size)
            return { status: 400, body: { error: "Unknown rule." } };
          if (!rules.length) return { status: 200, body: { message: "No rules selected." } };
          const result = yield* saveAndStartWorkSteps(q, {
            actor,
            repository,
            title: "Add Closeout rule checks for " + repository,
            brief: probeBrief(collection.main, rules),
            idempotencyKey:
              "probes:" +
              id +
              ":" +
              Bun.SHA256.hash(JSON.stringify(rules.map((r) => r.id).sort()), "hex"),
          });
          return result.ok
            ? {
                status: 200,
                body: { itemId: result.item.id, message: "Work item " + result.item.id },
              }
            : { status: 409, body: { error: result.refusal.message } };
        }
        const status = state && (yield* getJobSteps(q, state.jobId))?.status;
        if (status === "pending" || status === "running")
          return {
            status: 202,
            body: { message },
          };
        if (action === "read")
          return {
            status: 200,
            body: {
              collection,
              message:
                status === "dead"
                  ? "Collection failed. Check Workspace › Background helpers and try again."
                  : collection
                    ? `${collection.candidates.length} suggestions. Sources omitted for length: ${collection.omitted}.`
                    : "No saved suggestions.",
            },
          };
        const jobId = yield* enqueueJobSteps(q, {
          queue: PROBE_COLLECT_JOB,
          payload: actor,
          maxAttempts: 1,
        });
        yield* updateSettingSteps(q, key(actor), () => JSON.stringify({ jobId, collection }));
        return {
          status: 202,
          body: { jobId, message },
        };
      });
      if (reply.status === 202) emitJobReady(store);
      return reply;
    },
    async run(payload: unknown, signal: AbortSignal) {
      const input = StartSchema.parse(payload);
      const authorize = async () => {
        if (!(await store.run((q) => probeCollectionAllowedSteps(q, input))))
          throw new Error("Admin repository access required.");
      };
      await authorize();
      const located = options.locate(input.repository);
      if (!located) throw new Error("Repository unavailable.");
      const collection = await collectProbes({
        ...located,
        host: options,
        workspaceId: input.workspaceId,
        pawsRoot: options.pawsRoot,
        since: new Date(Date.now() - DEFAULT_SINCE_DAYS * 86_400_000),
        findings: async () => [],
        signal,
        authorize,
      });
      await store.transaction((q) =>
        updateSettingSteps(q, key(input), (raw) => JSON.stringify({ ...saved(raw), collection })),
      );
    },
  };
}

export type ProbeCollection = ReturnType<typeof createProbeCollection>;

export async function handleProbeCollectionRequest(
  request: Request,
  options: {
    collection: Pick<ProbeCollection, "start">;
    csrfToken: string;
    workspaceId: string;
    role?: string;
    userId?: string;
    trustedOrigin?: string;
  },
): Promise<Response> {
  if (!localRequest(request, options.trustedOrigin))
    return send(collectContract, 403, {
      error: "Probe collection is only available on the local Paws origin",
    });
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return send(collectContract, 403, { error: "Only workspace admins can collect probes." });
  if (request.method !== "POST") return send(collectContract, 405, { error: "Method not allowed" });
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return send(collectContract, 403, { error: "CSRF token missing" });
  let body: unknown;
  try {
    body = await readBody(collectContract, request, 128 * 1024);
  } catch (error) {
    if (error instanceof ContractBodyError && error.issues.length)
      return send(collectContract, 400, { error: "Name a repository as owner/repo." });
    return send(collectContract, 400, { error: "Expected a JSON body of at most 128 KiB" });
  }

  const reply = await options.collection.start({
    ...(typeof body === "object" ? body : {}),
    workspaceId: options.workspaceId,
    userId: options.userId ?? null,
  });
  return send(collectContract, reply.status, reply.body);
}
