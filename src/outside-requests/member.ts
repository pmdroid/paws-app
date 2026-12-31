import type { z } from "zod";
import { journalCaught } from "../core";
import type {
  MemberControlAction,
  MemberReceipt,
  MemberWork,
  PluginMember,
  Refused,
} from "../plugins";
import {
  attachmentHasText,
  attachmentView,
  redactAttachmentText,
  textStart,
  type RuntimeAttachments,
} from "./attachments";
import {
  ATTACHMENT_TEXT_BYTES,
  INPUTS,
  RUNTIME_LIMITS,
  WORK_CONTROL_SCOPE,
  type RefusalCode,
  type RuntimeReadScope,
  type WorkControl,
} from "./contract";
import type { AttachmentWriter } from "./file-writer";
import {
  checksOf,
  detailOf,
  eventsOf,
  questionOf,
  repositoryOf,
  summaryOf,
  waitOf,
} from "./projection";
import type { RuntimeReader, WorkFacts } from "./reader";
import type { WorkWriter } from "./writer";

const FINISHED = new Set(["merged", "completed", "stopped"]);
const FINISHED_WINDOW_MS = 24 * 60 * 60_000;

export interface MemberOptions {
  reader: RuntimeReader;
  writer?: WorkWriter;
  control?: WorkControl;
  attachments?: RuntimeAttachments;
  attachmentWriter?: AttachmentWriter;
  takeWrite: (grantId: string) => { allowed: true } | { allowed: false; retryAfterSeconds: number };
  now?: () => Date;
}

const refuse = (refused: RefusalCode, message: string): Refused => ({ refused, message });

const NOT_FOUND = refuse("not_found", "No work item with that id is visible to this connection.");
const NOT_VISIBLE = refuse("not_found", "Nothing with that id is visible to this connection.");
const NO_FILES = refuse("unavailable", "This Paws keeps no attachments.");
const NO_CHANGES = refuse("unavailable", "This Paws takes no changes from outside.");
const FAILED = refuse("unavailable", "Paws can't answer that right now. Try again.");

const DEPENDENCY_ERRORS = {
  not_found:
    "No work item with that key is visible to this connection, or it is not yours to change.",
  work_finished: "The work item has finished, so its dependencies can't change.",
  dependency_cycle: "These dependencies would make a work item wait for itself.",
  too_many_dependencies: "A work item can wait for at most 20 others.",
  managed_relation: "This work came from an issue. Change what blocks it in the issue's source.",
} as const;

const CONTROL_ERRORS = {
  not_found: NOT_FOUND.message,
  version_conflict: "The work changed since you read it. Read it again.",
  not_available: "That action isn't available in the work's current state.",
  insufficient_scope:
    "This connection can't pause, resume or stop work. Connect again and allow it.",
  unavailable: "Paws can't change work right now. Try again with a new idempotency key.",
} as const;
const isControlError = (reason: string | null): reason is keyof typeof CONTROL_ERRORS =>
  reason !== null && Object.hasOwn(CONTROL_ERRORS, reason);

function finishedAt(item: WorkFacts): number {
  return Date.parse(item.finishedAt ?? item.pr?.mergedAt ?? item.stateTimes?.until ?? "");
}

function selectWork(
  items: readonly WorkFacts[],
  input: z.output<typeof INPUTS.list>,
  now: number,
): WorkFacts[] {
  const repository = input.repository?.toLowerCase();
  return items.filter((item) => {
    if (repository !== undefined && repositoryOf(item) !== repository) return false;
    const finished = FINISHED.has(item.state);
    if (input.state === "all") return true;
    if (input.state === "open") return !finished;
    return finished && now - finishedAt(item) <= FINISHED_WINDOW_MS;
  });
}

/* Security: What one plugin call may do for one member. The scope comes from the connection Paws just checked, never from the plugin. Each method checks its input, and each change first needs the scope and a place in the limit of changes. */
export function createMember(scope: RuntimeReadScope, options: MemberOptions): PluginMember {
  const { reader, writer, control, attachments } = options;
  const files = options.attachmentWriter ?? attachments?.store.writer;
  const clock = options.now ?? (() => new Date());
  const may = {
    change: scope.write === true,
    control: scope.scopes?.includes(WORK_CONTROL_SCOPE) === true,
  };

  /* Why: What Paws throws can name a table or a path, so a plugin only learns that it failed. */
  async function answer<S extends z.ZodType, T>(
    schema: S,
    input: unknown,
    work: (value: z.output<S>) => Promise<T | Refused>,
  ): Promise<T | Refused> {
    const parsed = schema.safeParse(input);
    if (!parsed.success) {
      const [issue] = parsed.error.issues;
      const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
      return refuse("invalid_input", `${where}${issue?.message ?? "This input is not valid."}`);
    }
    try {
      return await work(parsed.data);
    } catch (error) {
      journalCaught(error, "answer a request from outside");
      return FAILED;
    }
  }

  async function change<S extends z.ZodType, T>(
    schema: S,
    input: unknown,
    work: (value: z.output<S>) => Promise<T | Refused>,
    allowed = may.change,
  ): Promise<T | Refused> {
    if (!allowed)
      return refuse(
        "insufficient_scope",
        "This connection can only read. Connect again and allow changes.",
      );
    return answer(schema, input, async (value) => {
      const taken = options.takeWrite(scope.grantId);
      if (!taken.allowed)
        return refuse(
          "rate_limited",
          `Too many writes. Try again in ${taken.retryAfterSeconds} seconds.`,
        );
      return work(value);
    });
  }

  function act(action: MemberControlAction) {
    return async (
      workId: string,
      request: { expectedVersion: number; idempotencyKey: string },
    ): Promise<MemberReceipt | Refused> => {
      if (!may.control) return refuse("insufficient_scope", CONTROL_ERRORS.insufficient_scope);
      return change(
        INPUTS.control,
        { workId, ...request },
        async (call) => {
          if (control === undefined) return refuse("unavailable", CONTROL_ERRORS.unavailable);
          const receipt = await control.request(scope, { action, ...call });
          if (receipt.status !== "refused" || !isControlError(receipt.reason)) return receipt;
          const refused = refuse(receipt.reason, CONTROL_ERRORS[receipt.reason]);
          return { ...refused, receiptId: receipt.receiptId };
        },
        may.control,
      );
    };
  }

  return {
    may,
    work: {
      list: (select = {}) =>
        answer(INPUTS.list, select, async (input) => {
          const now = clock().getTime();
          const { generatedAt, items } = await reader.listWork(scope);
          return {
            generatedAt,
            items: selectWork(items, input, now).map((item): MemberWork => summaryOf(item, now)),
          };
        }),
      get: (workId) =>
        answer(INPUTS.id, workId, async (id) => {
          const detail = await reader.getWork(scope, id);
          if (detail === null) return NOT_FOUND;
          const now = clock();
          const work = detailOf(detail, now.getTime());
          return { generatedAt: now.toISOString(), evidence: work.execution.evidence, work };
        }),
      events: (workId, page = {}) =>
        answer(INPUTS.events, { id: workId, ...page }, async ({ id, offset, limit }) => {
          const detail = await reader.getWork(scope, id);
          if (detail === null) return NOT_FOUND;
          const now = clock();
          const generatedAt = now.toISOString();
          const item = detail.issue;
          return {
            generatedAt,
            evidence:
              item.timeline === undefined
                ? { state: "unknown" as const, observedAt: null, missing: ["events"] }
                : { state: "fresh" as const, observedAt: generatedAt },
            id: item.id,
            attempt: summaryOf(item, now.getTime()).attempt,
            ...eventsOf(item, offset, limit),
          };
        }),
      checks: (workId, number) =>
        answer(INPUTS.checks, { id: workId, attempt: number }, async ({ id, attempt }) => {
          const detail = await reader.getWork(scope, id);
          if (detail === null) return NOT_FOUND;
          const generatedAt = clock().toISOString();
          const { found, ...checks } = checksOf(detail, attempt);
          if (!found) return refuse("not_found", "No Closeout attempt with that number.");
          return {
            generatedAt,
            evidence:
              checks.attempts.length === 0
                ? { state: "unknown" as const, observedAt: null, missing: ["closeout"] }
                : { state: "fresh" as const, observedAt: generatedAt },
            id: detail.issue.id,
            ...checks,
          };
        }),
      add: (work) =>
        change(INPUTS.add, work, async (input) => {
          if (writer === undefined) return NO_CHANGES;
          const result = await writer.addWork(scope, input);
          return "refused" in result ? refuse(result.code ?? "refused", result.message) : result;
        }),
      start: (id, idempotencyKey) =>
        change(INPUTS.start, { id, idempotencyKey }, async (input) =>
          writer === undefined ? NO_CHANGES : writer.startWork(scope, input),
        ),
      setDependencies: (key, dependsOn) =>
        change(INPUTS.dependencies, { key, dependsOn }, async (input) => {
          if (writer === undefined) return NO_CHANGES;
          const result = await writer.setDependencies(scope, input);
          return result.ok
            ? { key: input.key, blockers: result.blockers }
            : refuse(result.reason, DEPENDENCY_ERRORS[result.reason]);
        }),
      pause: act("pause"),
      resume: act("resume"),
      stop: act("stop"),
    },
    capacity: () =>
      answer(INPUTS.list, { state: "all" }, async () => {
        const generatedAt = clock().toISOString();
        const [facts, work] = await Promise.all([reader.capacity(scope), reader.listWork(scope)]);
        const waiting = { slot: 0, quota: 0, runner: 0 };
        for (const item of work.items) {
          const kind = waitOf(item)?.kind;
          if (kind === "slot" || kind === "quota" || kind === "runner") waiting[kind] += 1;
        }
        const missing = [
          ...(facts.slots === null ? ["slots"] : []),
          ...(facts.runners === null ? ["runners"] : []),
        ];
        const { observedAt, slots, runners } = facts;
        return {
          generatedAt,
          evidence:
            observedAt === null
              ? { state: "unknown" as const, observedAt, missing: ["capacity"] }
              : missing.length > 0
                ? { state: "partial" as const, observedAt, missing }
                : { state: "fresh" as const, observedAt },
          slots,
          runners,
          accounts: facts.accounts.slice(0, RUNTIME_LIMITS.maxAccounts),
          waiting,
        };
      }),
    questions: (workId) =>
      answer(INPUTS.id.optional(), workId, async (id) => {
        if (id !== undefined && (await reader.getWork(scope, id)) === null) return NOT_FOUND;
        const { generatedAt, questions } = await reader.listQuestions(scope);
        return {
          generatedAt,
          questions: questions
            .filter((question) => id === undefined || question.itemId === id)
            .map(questionOf)
            .sort(
              (left, right) =>
                left.asked_at.localeCompare(right.asked_at) || left.id.localeCompare(right.id),
            ),
        };
      }),
    files: {
      list: (workId) =>
        answer(INPUTS.id, workId, async (id) => {
          if (attachments === undefined) return NO_FILES;
          const itemId = (await reader.getWork(scope, id))?.issue.workItemId;
          if (itemId === undefined) {
            await attachments.store.denied(scope, clock().getTime());
            return NOT_VISIBLE;
          }
          const found = await attachments.store.files(itemId);
          const origin = attachments.origin();
          return {
            attachments: found.map((file) => attachmentView(file, origin)),
            usage: {
              files: found.length,
              bytes: found.reduce((sum, file) => sum + file.sizeBytes, 0),
            },
          };
        }),
      get: (fileId) =>
        answer(INPUTS.id, fileId, async (id) => {
          if (attachments === undefined) return NO_FILES;
          const { store } = attachments;
          const file = await store.file(id);
          const work = file === null ? null : await store.work(file.itemId, scope.workspaceId);
          const detail = work === null ? null : await reader.getWork(scope, work.publicId);
          if (file === null || work === null || detail?.issue.workItemId !== file.itemId) {
            await store.denied(scope, clock().getTime());
            return NOT_VISIBLE;
          }
          const view = attachmentView(file, attachments.origin());
          // Security: Only the member's own work shows what is inside a file.
          if (!attachmentHasText(file) || work.owner !== scope.userId) return view;
          const start = await store.readStart(file.id, ATTACHMENT_TEXT_BYTES);
          const truncated = start !== null && file.sizeBytes > start.byteLength;
          const text = start === null ? null : textStart(start, truncated);
          return text === null
            ? view
            : {
                ...view,
                untrusted_text: redactAttachmentText(text, attachments.secretsIn),
                truncated,
              };
        }),
      add: (file) =>
        change(INPUTS.addFile, file, async (input) => {
          if (files === undefined) return NO_FILES;
          const result = await files.add(scope, input, attachments?.origin() ?? null);
          return "error" in result ? refuse(result.error, result.message) : result;
        }),
      remove: (id, idempotencyKey) =>
        change(INPUTS.removeFile, { id, idempotencyKey }, async (input) => {
          if (files === undefined) return NO_FILES;
          const result = await files.remove(scope, input);
          return "error" in result ? refuse(result.error, result.message) : result;
        }),
    },
  };
}
