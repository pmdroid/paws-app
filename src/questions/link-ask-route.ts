import { send, readBody } from "../http-contract";
import { linkContract as contract, MAX_NOTE } from "./http-contracts";
import {
  workspaceMemberUsable,
  auditWorkspaceAccessSteps,
  getLinkAskSteps,
  getWorkItemSteps,
  LINK_ASK_DECISIONS,
  LINK_ASK_NOTE_REQUIRED,
  workspaceMemberSteps,
  workspaceReachesItemSteps,
  type LinkAskDecision,
  type Db,
  type WorkspaceMember,
} from "../db";
import { pawsAnswererId } from "./answer-route";

export const LINK_ASK_ANSWER_PATH = "/api/link-asks";

const MAX_BYPASSES = 100;

export const LINK_ASK_ANSWERERS =
  "Only the person who started this work or a workspace admin can decide this.";

type LinkAskAnswer = (input: {
  questionId: string;
  decision: LinkAskDecision;
  note: string | null;
  bypasses?: { checkId: string; reason: string }[];
  answeredBy: string;
  actor: { workspaceId: string; userId: string; name: string };
  workspaceAdmin?: boolean;
}) => Promise<"answered" | "forbidden" | "rejected">;

export type LinkAskAnswerOptions = {
  store: Db;
  principal: { workspaceId: string; userId: string } | undefined;
  sessionIds: readonly string[] | undefined;
  submit: LinkAskAnswer;
  now?: () => number;
};

export function linkAnswererId(member: WorkspaceMember): string {
  return member.linearUserId ?? pawsAnswererId(member.userId);
}

export async function handleLinkAskAnswer(
  request: Request,
  options: LinkAskAnswerOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== LINK_ASK_ANSWER_PATH) return null;
  const { store, principal, sessionIds } = options;
  if (principal === undefined || sessionIds === undefined)
    return send(contract, 401, { error: "Sign in to Paws." });
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  const body = await readBody(
    contract,
    new Request(request, { headers: { "content-type": "application/json" } }),
    25 * 1024 * 1024,
  ).catch(() => null);
  if (!body) return send(contract, 400, { error: "Send a question, a decision and a note." });
  const note = body.note ?? "";
  const { questionId, decision } = body;
  const ask = await store.run((q) => getLinkAskSteps(q, questionId));
  const item = ask ? await store.run((q) => getWorkItemSteps(q, ask.itemId)) : null;
  if (
    !ask ||
    ask.closedAt !== null ||
    item === null ||
    !(await store.run((q) =>
      workspaceReachesItemSteps(q, item, { workspaceId: principal.workspaceId, sessionIds }),
    ))
  )
    return send(contract, 409, { error: "This decision is no longer waiting. Refresh the issue." });
  if (!LINK_ASK_DECISIONS[ask.kind].includes(decision))
    return send(contract, 400, { error: "That decision does not fit this question." });
  const bypassing = ask.kind === "bypass" && decision === "approve";
  const bypasses = bypassing ? readBypasses(body.bypasses) : undefined;
  if (bypasses === null)
    return send(contract, 400, {
      error: "Select a failed check and write why it may be bypassed.",
    });
  if (LINK_ASK_NOTE_REQUIRED.has(decision) && note.trim() === "")
    return send(contract, 400, {
      error: decision === "answer" ? "Write your answer." : "Write what to change.",
    });
  if (ask.kind === "rule" && note.trim() === "")
    return send(contract, 400, { error: "Write why the rule may break." });
  const member = await store.run((q) =>
    workspaceMemberSteps(q, principal.workspaceId, principal.userId),
  );
  const subject = `${item.key ?? item.id} ${ask.headCommit.slice(0, 7)} ${ask.kind}`;
  const refuse = async () => {
    await store.run((q) =>
      auditWorkspaceAccessSteps(q, {
        workspaceId: principal.workspaceId,
        userId: principal.userId,
        action: "decision.refused",
        subject,
        now: (options.now ?? Date.now)(),
      }),
    );
    return send(contract, 403, { error: LINK_ASK_ANSWERERS });
  };
  if (!workspaceMemberUsable(member)) return refuse();
  const answeredBy = linkAnswererId(member);
  const result = await options.submit({
    questionId: ask.questionId,
    decision,
    note: note.trim() || null,
    ...(bypasses ? { bypasses } : {}),
    answeredBy,
    actor: { workspaceId: principal.workspaceId, userId: principal.userId, name: member.name },
    ...(member.role === "admin" ? { workspaceAdmin: true } : {}),
  });
  if (result === "answered") return send(contract, 200, { ok: true });
  if (result === "forbidden") return refuse();
  return send(contract, 409, { error: "This decision is no longer waiting. Refresh the issue." });
}

function readBypasses(input: unknown): { checkId: string; reason: string }[] | null {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_BYPASSES) return null;
  const bypasses: { checkId: string; reason: string }[] = [];
  for (const entry of input as unknown[]) {
    if (typeof entry !== "object" || entry === null) return null;
    const { checkId, reason } = entry as { checkId?: unknown; reason?: unknown };
    if (
      typeof checkId !== "string" ||
      typeof reason !== "string" ||
      checkId.trim() === "" ||
      reason.trim() === "" ||
      reason.length > MAX_NOTE ||
      bypasses.some((bypass) => bypass.checkId === checkId)
    )
      return null;
    bypasses.push({ checkId, reason: reason.trim() });
  }
  return bypasses;
}
