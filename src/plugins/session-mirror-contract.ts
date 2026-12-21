import type {
  IssueProvider,
  IssueWebhookRequest,
  SessionMirror,
  SessionMirrorEvent,
  SessionMirrorInboundEvent,
} from "./api";
import type { IssueProviderContractCheck } from "./issue-provider-contract";

/**
 * What a provider author supplies to run the session mirror contract with no Paws server: the
 * mirror, an outside issue it can show a session on, and deliveries built with synthetic
 * credentials that carry what a person did in that session.
 */
export type SessionMirrorContractFixture = {
  mirror: SessionMirror;
  provider: IssueProvider;
  instance: string;
  issue: { externalId: string; key: string };
  /** A correctly signed delivery that carries at least one session event for `sessionId`. */
  signedSessionWebhook(sessionId: string): IssueWebhookRequest;
  /** The same delivery with its body changed after signing. */
  tamperedSessionWebhook(sessionId: string): IssueWebhookRequest;
  /** The event ids the outside session shows for a Paws session, when the source can be read. */
  shownEventIds?(sessionId: string): Promise<readonly string[]>;
};

const INBOUND_KINDS = new Set(["message", "answer", "stop"]);

/** What is wrong with an event a mirror sent back, or null when core can take it. */
export function sessionMirrorInboundProblem(
  event: SessionMirrorInboundEvent,
  instance: string,
): string | null {
  const text = (value: unknown) => typeof value === "string" && value.length > 0;
  if (typeof event !== "object" || event === null) return "not an event";
  if (event.instance !== instance) return `instance is ${JSON.stringify(event.instance)}`;
  if (!text(event.eventId)) return "eventId is empty";
  if (!text(event.sessionId)) return "sessionId is empty";
  if (!INBOUND_KINDS.has(event.kind)) return `kind is ${JSON.stringify(event.kind)}`;
  if (!text(event.actor?.id)) return "actor has no id";
  if (!Number.isFinite(event.occurredAtMs)) return "occurredAtMs is not a number";
  if (event.kind !== "stop" && !(text(event.body) && event.body.trim().length > 0))
    return "body is empty";
  if (event.kind === "answer" && !text(event.questionId)) return "questionId is empty";
  return null;
}

/** A whole session, as core would hand it to a mirror: one event of every kind, in order. */
export function sessionMirrorContractEvents(session: {
  sessionId: string;
  itemId: string;
  issue: { externalId: string; key: string };
  startAtMs?: number;
}): SessionMirrorEvent[] {
  const startAtMs = session.startAtMs ?? 1_800_000_000_000;
  const parts: (SessionMirrorEvent extends infer E
    ? E extends SessionMirrorEvent
      ? Omit<E, "eventId" | "sessionId" | "itemId" | "issue" | "sequence" | "occurredAtMs">
      : never
    : never)[] = [
    { kind: "session_started" },
    { kind: "thought", body: "Reading the issue." },
    {
      kind: "plan",
      steps: [
        { content: "Implement", status: "inProgress" },
        { content: "Verify", status: "pending" },
      ],
    },
    { kind: "action", body: "Ran the tests." },
    {
      kind: "question_opened",
      questionId: "contract-question",
      body: "Which colour?",
      options: [
        { value: "Blue", label: "Blue" },
        { value: "Green", label: "Green" },
      ],
      answerable: true,
    },
    { kind: "waiting_on_person", reason: "ask" },
    { kind: "question_answered", questionId: "contract-question", answer: "Blue" },
    { kind: "error", body: "The first push was refused." },
    { kind: "response", body: "The change is ready." },
    { kind: "summary", body: "Made the widget blue." },
    { kind: "session_ended", outcome: "completed" },
  ];
  return parts.map(
    (part, index) =>
      ({
        ...part,
        eventId: `contract:${session.sessionId}:${index + 1}`,
        sessionId: session.sessionId,
        itemId: session.itemId,
        issue: session.issue,
        sequence: index + 1,
        occurredAtMs: startAtMs + index,
      }) as SessionMirrorEvent,
  );
}

/**
 * Run the session mirror contract: the mirror takes a whole session in order, a redelivery shows
 * nothing twice, two sessions stay apart, and what people do in the outside session comes back
 * verified and normalised. Authorisation and what each act does belong to core and are tested there.
 */
export async function runSessionMirrorContract(
  fixture: SessionMirrorContractFixture,
): Promise<IssueProviderContractCheck[]> {
  const { mirror, provider, instance } = fixture;
  const checks: IssueProviderContractCheck[] = [];
  async function check(name: string, body: () => Promise<string | null | void>) {
    try {
      const problem = await body();
      checks.push(problem ? { name, ok: false, detail: problem } : { name, ok: true });
    } catch (error) {
      checks.push({
        name,
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const first = sessionMirrorContractEvents({
    sessionId: "contract-session-1",
    itemId: "contract-item-1",
    issue: fixture.issue,
  });
  const second = sessionMirrorContractEvents({
    sessionId: "contract-session-2",
    itemId: "contract-item-2",
    issue: fixture.issue,
  });

  await check("the mirror takes a whole session in order", async () => {
    for (const event of first) await mirror.deliver(event);
    const shown = await fixture.shownEventIds?.("contract-session-1");
    if (shown === undefined) return null;
    const order = first.map((event) => event.eventId).filter((id) => shown.includes(id));
    if (JSON.stringify(order) !== JSON.stringify(shown)) return "the session shows out of order";
    return shown.length > 0 ? null : "the session shows nothing";
  });

  await check("a redelivered event shows once", async () => {
    const before = await fixture.shownEventIds?.("contract-session-1");
    for (const event of first) await mirror.deliver(event);
    const after = await fixture.shownEventIds?.("contract-session-1");
    if (before === undefined || after === undefined) return null;
    return after.length === before.length
      ? null
      : `the session shows ${after.length} events after a redelivery, ${before.length} before`;
  });

  await check("two sessions stay apart", async () => {
    for (const event of second) await mirror.deliver(event);
    const shown = await fixture.shownEventIds?.("contract-session-2");
    if (shown === undefined) return null;
    const foreign = shown.filter((id) => !second.some((event) => event.eventId === id));
    return foreign.length ? `it shows ${foreign.length} event(s) of another session` : null;
  });

  let firstIds: string[] = [];
  await check("a signed delivery carries verified session events", async () => {
    const result = await provider.webhook(fixture.signedSessionWebhook("contract-session-1"));
    if (!result.verified) return `refused: ${result.reason}`;
    const events = result.sessionEvents ?? [];
    if (events.length === 0) return "no session events";
    for (const event of events) {
      const problem = sessionMirrorInboundProblem(event, instance);
      if (problem) return problem;
    }
    if (!events.some((event) => event.sessionId === "contract-session-1"))
      return "no event names the Paws session";
    firstIds = events.map((event) => event.eventId);
    return null;
  });

  await check("a redelivery normalises to the same session event ids", async () => {
    const result = await provider.webhook(fixture.signedSessionWebhook("contract-session-1"));
    if (!result.verified) return `refused: ${result.reason}`;
    const ids = (result.sessionEvents ?? []).map((event) => event.eventId);
    return JSON.stringify(ids) === JSON.stringify(firstIds)
      ? null
      : `ids ${JSON.stringify(ids)} differ from ${JSON.stringify(firstIds)}`;
  });

  await check("a tampered delivery carries no session events", async () => {
    const result = await provider.webhook(fixture.tamperedSessionWebhook("contract-session-1"));
    if (result.verified) return "verified";
    return "sessionEvents" in result ? "carries session events" : null;
  });

  return checks;
}
