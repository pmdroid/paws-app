import { z } from "zod";
import { ContractBodyError, readBody, send } from "../http-contract";
import {
  StartSchema,
  requestSchema,
  collectContract,
  collection as collectionSchema,
} from "./http-contracts";
export { collectContract, HTTP_CONTRACTS, type Collection } from "./http-contracts";
export { PROBE_COLLECT_JOB } from "./storage";
import {
  enqueueJobSteps,
  getJobSteps,
  emitJobReady,
  ITEM_DEPENDENCY,
  recordItemFiledIssuesSteps,
  type Q,
} from "../db";
import { helperStatus, type HelperHost } from "../helper-models";
import { localRequest, sameToken } from "../settings";
import { isWorkspaceAdmin } from "../workspace";
import { retryRacedWrite, saveAndStartWorkSteps, waitNotice } from "../work-start";
import type { AgentToolPlugin, ReviewCompletedEvent } from "../plugins";
import { CollectionRefused, collectProbes, type Located } from "./collect";
import {
  configuredSteps,
  outsidePullItemsSteps,
  probeCollectionAllowedSteps,
  snapshotSteps,
  saveSteps,
  visibleSteps,
  PROBE_COLLECT_JOB,
  type Start,
} from "./storage";

const denied = {
  status: 403,
  body: { error: "A workspace admin with repository access is required." },
};
const unavailable = {
  status: 409,
  body: { error: "Install and enable Rule suggestions to use saved collections." },
};
const changed = { status: 409, body: { error: "Reload the saved suggestions." } };
const message = "Collecting rules. Refresh to see the result.";
const queued = StartSchema.extend({ collectionId: z.string().min(1) });

export function createProbeCollection(
  options: HelperHost & {
    pawsRoot: string;
    plugin: () => AgentToolPlugin | null;
    clientId: () => Promise<string>;
    locate: (repository: string) => Located | null;
  },
) {
  const { store } = options;
  function* allowed(q: Q, actor: Start) {
    if (!(yield* probeCollectionAllowedSteps(q, actor))) return null;
    return yield* configuredSteps(q, actor.workspaceId, options.plugin());
  }
  return {
    async review({ workspaceId, event }: { workspaceId: string; event: ReviewCompletedEvent }) {
      const scope = { workspaceId, repository: event.repository };
      await store.transaction(function* (q) {
        const plugin = yield* configuredSteps(q, workspaceId, options.plugin());
        if (!plugin || event.name !== "review.completed") return;
        const row = yield* snapshotSteps(q, scope);
        const previous = row.state.examples ?? { rows: [], full: false };
        const examples = plugin.onEvent(previous, event);
        if (Bun.deepEquals(previous, examples)) return;
        row.state.examples =
          Buffer.byteLength(JSON.stringify(examples)) > 1024 * 1024
            ? { ...previous, full: true }
            : examples;
        yield* saveSteps(q, scope, row);
      });
    },
    async start(input: unknown): Promise<{ status: number; body: unknown }> {
      const parsed = requestSchema.safeParse(input);
      if (!parsed.success)
        return { status: 400, body: { error: "Choose an available repository." } };
      const { action, id, revision, keep, ...actor } = parsed.data;
      const { repository, workspaceId } = actor;
      if (!(await store.run((q) => probeCollectionAllowedSteps(q, actor)))) return denied;
      if (!(await store.run((q) => configuredSteps(q, workspaceId, options.plugin()))))
        return unavailable;
      if (action === "collect") {
        const status = await helperStatus(store, workspaceId);
        if (status !== "ready")
          return {
            status: 409,
            body: {
              error:
                status === "limit"
                  ? "Background helper budget exhausted."
                  : "Set up Background helpers to collect suggestions (" + status + ").",
            },
          };
      }
      const clientId = await options.clientId();
      const reply = await retryRacedWrite<{ status: number; body: unknown }>(store, function* (q) {
        if (!(yield* probeCollectionAllowedSteps(q, actor))) return denied;
        const plugin = yield* configuredSteps(q, workspaceId, options.plugin());
        if (!plugin) return unavailable;
        const row = yield* snapshotSteps(q, actor);
        const { state } = row;
        const { collection, jobId, itemIds = [] } = state;
        const status = jobId && (yield* getJobSteps(q, jobId))?.status;
        const busy = state.queued && (status === "pending" || status === "running");
        if (action !== "collect" && itemIds.length) {
          const visible = yield* visibleSteps(q, actor, clientId, itemIds);
          if (itemIds.some((item) => !visible.has(item))) return denied;
        }
        if (action === "keep") {
          if (
            !collection ||
            !collection.revision ||
            collection.id !== id ||
            collection.revision !== revision ||
            busy ||
            collection.itemId
          )
            return changed;
          const rules = collection.candidates.filter(
            (rule) => rule.decidable && keep?.includes(rule.id),
          );
          if (!rules.length || rules.length !== keep?.length || new Set(keep).size !== keep.length)
            return { status: 400, body: { error: "Choose one or more distinct saved rules." } };
          const result = yield* saveAndStartWorkSteps(q, {
            actor,
            repository,
            title: "Add Closeout rule checks for " + repository,
            brief: plugin.brief(collection.main, rules),
            // Security: Only people who see every work behind the rules may read this text, and a tracker knows no such limit.
            inPaws: true,
            idempotencyKey:
              "probes:" +
              id +
              ":" +
              Bun.SHA256.hash(JSON.stringify(rules.map((r) => r.id).sort()), "hex"),
          });
          // Invariant: Work whose flow was refused stays saved, so the suggestion has its work also then.
          const work = result.ok ? result : result.saved;
          if (!result.ok && !work) return { status: 409, body: { error: result.refusal.message } };
          const { item, start } = work!;
          const notice = result.ok && result.waits ? waitNotice(result.waits) : null;
          const says = result.ok
            ? (notice?.message ?? "")
            : `It is saved but did not start. ${result.refusal.message}`;
          // Security: A helper can quote any example in any suggestion. Inherit every input's visibility.
          yield* recordItemFiledIssuesSteps(
            q,
            [...new Set(itemIds)].map((itemId) => ({
              itemId,
              sourceKind: ITEM_DEPENDENCY,
              sourceRef: item.id,
              identifier: item.key,
              title: item.title,
              url: null,
              started: start.startedAt !== null,
              runId: null,
              filedAt: start.proposedAt,
            })),
          );
          collection.itemId = item.id;
          collection.kept = rules.map((rule) => rule.id);
          collection.revision++;
          yield* saveSteps(q, actor, row);
          return {
            status: 200,
            body: {
              collection,
              itemId: item.id,
              message: `Work item ${item.id}${says && `. ${says}`}`,
              ...(notice?.path && { waitsAt: notice.path }),
            },
          };
        }
        if (busy) return { status: 202, body: { jobId, message } };
        if (action === "read") {
          const warning = state.examples?.full
            ? " Review storage is full or truncated. Earlier examples are retained."
            : "";
          const summary =
            state.error ??
            (state.queued
              ? "Collection interrupted. Collect again."
              : collection
                ? `${collection.candidates.length} suggestions.`
                : "No saved suggestions. Choose Collect to start.");
          return { status: 200, body: { collection, message: summary + warning } };
        }
        const collectionId = crypto.randomUUID();
        const next = yield* enqueueJobSteps(q, {
          queue: PROBE_COLLECT_JOB,
          payload: { ...actor, collectionId },
          maxAttempts: 1,
        });
        Object.assign(state, { jobId: next, queued: collectionId, error: undefined });
        yield* saveSteps(q, actor, row);
        return { status: 202, body: { jobId: next, message } };
      });
      if (reply.status === 202) emitJobReady(store);
      return reply;
    },
    async run(payload: unknown, signal: AbortSignal, jobId: number) {
      // Invariant: A legacy queued request has no collection ID and is never allowed to spend helper budget.
      const parsed = queued.safeParse(payload);
      if (!parsed.success) return;
      const { collectionId, ...actor } = parsed.data;
      const { workspaceId, repository } = actor;
      const current = function* (q: Q) {
        const row = yield* snapshotSteps(q, actor);
        return row.state.queued === collectionId && row.state.jobId === jobId ? row : null;
      };
      try {
        const clientId = await options.clientId();
        const inputs = await store.transaction(function* (q) {
          const row = yield* current(q);
          if (!row) return null;
          const plugin = yield* allowed(q, actor);
          if (!plugin) throw new CollectionRefused("Access changed.");
          const rows = row.state.examples?.rows ?? [];
          const visible = yield* visibleSteps(
            q,
            actor,
            clientId,
            rows.flatMap((r) => r.items.map((i) => i.itemId)),
          );
          return {
            plugin,
            examples: rows.filter((r) => r.items.every((i) => visible.has(i.itemId))),
          };
        });
        if (!inputs) return;
        const located = options.locate(repository);
        if (!located) throw new CollectionRefused("Repository unavailable.");
        const ids = inputs.examples.flatMap((r) => r.items.map((i) => i.itemId));
        const authorize = function* (q: Q) {
          const row = yield* current(q);
          if (!row || (yield* allowed(q, actor)) !== inputs.plugin)
            throw new CollectionRefused("Access changed.");
          const visible = yield* visibleSteps(q, actor, clientId, ids);
          if (ids.some((id) => !visible.has(id))) throw new CollectionRefused("Access changed.");
          return row;
        };
        const result = await collectProbes({
          ...located,
          ...inputs,
          id: collectionId,
          host: options,
          workspaceId,
          pawsRoot: options.pawsRoot,
          signal,
          authorize: async () => {
            await store.transaction(authorize);
          },
          outsideItems: async (pullNumbers) => {
            const { outside, visible } = await store.run(function* (q) {
              const found = yield* outsidePullItemsSteps(q, located.repository, pullNumbers);
              const items = [...found.values()].flat();
              return { outside: found, visible: yield* visibleSteps(q, actor, clientId, items) };
            });
            return new Map(
              [...outside].map(([number, items]) => {
                if (!items.every((item) => visible.has(item))) return [number, null];
                ids.push(...items);
                return [number, items];
              }),
            );
          },
        });
        signal.throwIfAborted();
        await store.transaction(function* (q) {
          const row = yield* authorize(q);
          const collection = collectionSchema.parse({ ...result.collection, revision: 1 });
          if (Buffer.byteLength(JSON.stringify(collection)) > 1024 * 1024)
            throw new CollectionRefused("Collection too large.");
          Object.assign(row.state, {
            collection,
            itemIds: result.itemIds,
            queued: undefined,
            error: undefined,
          });
          yield* saveSteps(q, actor, row);
        });
      } catch (error) {
        const failure = signal.aborted
          ? "Collection cancelled."
          : error instanceof CollectionRefused
            ? error.message
            : "Collection failed. Check repository access and Background helpers.";
        await store.transaction(function* (q) {
          const row = yield* current(q);
          if (!row) return;
          row.state.error = failure;
          delete row.state.queued;
          yield* saveSteps(q, actor, row);
        });
        throw new Error(failure, { cause: error });
      }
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
