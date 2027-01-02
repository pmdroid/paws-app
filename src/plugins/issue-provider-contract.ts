import type {
  IssueProvider,
  IssueProviderActor,
  IssueProviderBrief,
  IssueProviderEvent,
  IssueProviderStatus,
  IssueWebhookRequest,
} from "./api";

/* Security: What a provider author supplies to run the contract against their provider with no Paws server: a real issue and actor the provider can read, and deliveries built with synthetic credentials. */
export type IssueProviderContractFixture = {
  provider: IssueProvider;
  instance: string;
  issue: { externalId: string; key: string };
  missingExternalId: string;
  actor: IssueProviderActor;
  /* Invariant: A correctly signed delivery that carries at least one event for `issue`. */
  signedWebhook(): IssueWebhookRequest;
  tamperedWebhook(): IssueWebhookRequest;
  staleWebhook?(): IssueWebhookRequest;
  readStatus?(externalId: string): Promise<IssueProviderStatus | null>;
};

export type IssueProviderContractCheck = { name: string; ok: boolean; detail?: string };

export function contractChecks() {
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
  return { checks, check };
}

/* Why: Method names that would put conversations into the shared contract. None may exist. */
const CONVERSATION_METHODS = [
  "askQuestion",
  "postProgress",
  "postMessage",
  "sendMessage",
  "createSession",
  "updateSession",
  "answer",
  "onAnswer",
  "elicit",
  "createSubIssues",
];

const EVENTS = new Set(["start_requested", "issue_changed", "issue_closed"]);
const STATUSES: readonly IssueProviderStatus[] = ["started", "in_review", "done", "cancelled"];

function eventProblem(event: IssueProviderEvent, instance: string): string | null {
  if (event.instance !== instance) return `instance is ${JSON.stringify(event.instance)}`;
  if (typeof event.eventId !== "string" || event.eventId.length === 0) return "eventId is empty";
  if (typeof event.externalId !== "string" || event.externalId.length === 0)
    return "externalId is empty";
  if (!EVENTS.has(event.event)) return `event is ${JSON.stringify(event.event)}`;
  if (!Number.isFinite(event.occurredAtMs)) return "occurredAtMs is not a number";
  if (event.actor !== null && (typeof event.actor?.id !== "string" || event.actor.id.length === 0))
    return "actor has no id";
  return null;
}

/* Why: Core drops what is over these limits, so a provider must stay within them. */
const MAX_LABELS = 100;
const MAX_NAME = 200;

function nameProblem(field: string, value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0) return `${field} is empty`;
  return value.length > MAX_NAME ? `${field} is over ${MAX_NAME} characters` : null;
}

/* Security: The key is only shown, so it may have any form, such as acme/app#12. It stays one short, visible line, because it goes into the journal. Intake drops a key that has a problem here. */
export function blockerKeyProblem(key: unknown): string | null {
  const problem = nameProblem("a blocker key", key);
  if (problem) return problem;
  return /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(String(key))
    ? "a blocker key has control or invisible characters"
    : null;
}

function labelsProblem(labels: readonly string[] | undefined): string | null {
  if (labels === undefined) return null;
  if (labels.length > MAX_LABELS) return `there are over ${MAX_LABELS} labels`;
  for (const label of labels) {
    const problem = nameProblem("a label", label);
    if (problem) return problem;
  }
  return null;
}

function briefScopeProblem(brief: IssueProviderBrief): string | null {
  for (const field of ["team", "project"] as const) {
    const ref = brief[field];
    if (!ref) continue;
    const problem =
      nameProblem(`${field} id`, ref.id) ??
      (ref.name === null ? null : nameProblem(`${field} name`, ref.name));
    if (problem) return problem;
  }
  if (brief.projectLead != null) {
    const problem = nameProblem("projectLead", brief.projectLead);
    if (problem) return problem;
  }
  return labelsProblem(brief.labels);
}

/* Invariant: Run the issue provider contract: verification before normalisation, stable event ids across redeliveries and polls, briefs and normalised errors, status, links and the closing keyword. Authorisation, de-duplication and the work lifecycle belong to core and are tested there. */
export async function runIssueProviderContract(
  fixture: IssueProviderContractFixture,
): Promise<IssueProviderContractCheck[]> {
  const { provider, instance } = fixture;
  const { checks, check } = contractChecks();

  await check("the interface has no conversation methods", async () => {
    const found = CONVERSATION_METHODS.filter(
      (name) => typeof (provider as unknown as Record<string, unknown>)[name] === "function",
    );
    return found.length ? `has ${found.join(", ")}` : null;
  });

  await check("it reports itself connected", async () => {
    const connection = await provider.connection();
    return connection.connected ? null : `not connected: ${connection.reason}`;
  });

  let firstIds: string[] = [];
  await check("a signed delivery is verified and normalised", async () => {
    const result = await provider.webhook(fixture.signedWebhook());
    if (!result.verified) return `refused: ${result.reason}`;
    if (result.events.length === 0) return "no events";
    for (const event of result.events) {
      const problem = eventProblem(event, instance);
      if (problem) return problem;
    }
    if (!result.events.some((event) => event.externalId === fixture.issue.externalId))
      return "no event names the fixture issue";
    firstIds = result.events.map((event) => event.eventId);
    return null;
  });

  await check("a redelivery normalises to the same event ids", async () => {
    const result = await provider.webhook(fixture.signedWebhook());
    if (!result.verified) return `refused: ${result.reason}`;
    const ids = result.events.map((event) => event.eventId);
    return JSON.stringify(ids) === JSON.stringify(firstIds)
      ? null
      : `ids ${JSON.stringify(ids)} differ from ${JSON.stringify(firstIds)}`;
  });

  await check("a tampered delivery is refused and carries no events", async () => {
    const result = await provider.webhook(fixture.tamperedWebhook());
    if (result.verified) return "verified";
    return "events" in result ? "carries events" : null;
  });

  if (fixture.staleWebhook)
    await check("a stale delivery is refused", async () => {
      const result = await provider.webhook(fixture.staleWebhook!());
      return result.verified ? "verified" : null;
    });

  await check("polling twice from one cursor gives the same events", async () => {
    const first = await provider.poll(null);
    for (const event of first.events) {
      const problem = eventProblem(event, instance);
      if (problem) return problem;
    }
    const again = await provider.poll(null);
    const ids = (events: readonly IssueProviderEvent[]) =>
      JSON.stringify(events.map((event) => event.eventId));
    if (ids(first.events) !== ids(again.events)) return "the events differ";
    const next = await provider.poll(first.cursor);
    const repeated = next.events.filter((event) =>
      first.events.some((seen) => seen.eventId === event.eventId),
    );
    return repeated.length ? `the next poll repeats ${repeated.length} event(s)` : null;
  });

  await check("load returns the issue's brief", async () => {
    const brief = await provider.load(fixture.issue.externalId);
    if (brief === null) return "null";
    if (brief.externalId !== fixture.issue.externalId) return `externalId is ${brief.externalId}`;
    if (brief.key !== fixture.issue.key) return `key is ${brief.key}`;
    if (brief.title.trim().length === 0) return "the title is empty";
    return briefScopeProblem(brief);
  });

  await check("load of a missing issue returns null", async () => {
    const brief = await provider.load(fixture.missingExternalId);
    return brief === null ? null : "returned a brief";
  });

  if (provider.dependencies)
    await check("dependencies name the blocking issues", async () => {
      const blockers = await provider.dependencies!(fixture.issue.externalId);
      for (const blocker of blockers) {
        const { externalId, key, labels } =
          typeof blocker === "string"
            ? { externalId: blocker, key: undefined, labels: undefined }
            : blocker;
        const problem =
          nameProblem("a blocker id", externalId) ??
          (key === undefined ? null : blockerKeyProblem(key)) ??
          labelsProblem(labels);
        if (problem) return problem;
      }
      return null;
    });

  await check("resolveActor names the actor", async () => {
    const actor = await provider.resolveActor(fixture.actor);
    if (actor === null) return "null";
    return actor.id === fixture.actor.id ? null : `id is ${actor.id}`;
  });

  await check("every status is safe to repeat", async () => {
    for (const status of STATUSES) {
      await provider.setStatus(fixture.issue.externalId, status);
      await provider.setStatus(fixture.issue.externalId, status);
      const read = await fixture.readStatus?.(fixture.issue.externalId);
      if (read !== undefined && read !== status) return `${status} read back as ${read}`;
    }
    return null;
  });

  await check("the session link can be posted again", async () => {
    const link = { url: "https://paws.example.test/sessions/contract", title: "Paws session" };
    await provider.postSessionLink(fixture.issue.externalId, link);
    await provider.postSessionLink(fixture.issue.externalId, link);
  });

  await check("a pull request can be linked as it changes state", async () => {
    const pull = {
      repository: "example/widgets",
      number: 1,
      url: "https://code.example.test/example/widgets/pull/1",
    };
    await provider.linkPullRequest(fixture.issue.externalId, { ...pull, state: "open" });
    await provider.linkPullRequest(fixture.issue.externalId, { ...pull, state: "merged" });
  });

  async function newIssue(where: { sourceId: string } | { place: string }) {
    const request = {
      ...where,
      id: crypto.randomUUID(),
      title: "Contract issue",
      body: "Made by the contract.",
      workUrl: "https://paws.example.test/dashboard/issues/contract",
    };
    const checkSince = Date.now() - 60 * 60_000;
    const made = await provider.create!(request);
    if (made.kind !== "created") return { problem: `the answer is ${made.kind}` };
    if (!made.externalId || !made.key || !URL.canParse(made.url))
      return { problem: "the new issue has no id, key or address" };
    const found = await provider.create!({ ...request, checkSince });
    const same = (["externalId", "key", "url"] as const).every(
      (field) => found.kind === "created" && found[field] === made[field],
    );
    return same ? { made } : { problem: `a check answers ${JSON.stringify(found)}` };
  }

  if (provider.create)
    await check("a new issue is found again by its request", async () => {
      return (await newIssue({ sourceId: fixture.issue.externalId })).problem;
    });

  if (provider.create && provider.places)
    await check("a new issue in a place loads and asks for no work", async () => {
      let { items, next } = await provider.places!(null);
      while (!items.length && next !== null) ({ items, next } = await provider.places!(next));
      if (!items[0]) return "there is no place";
      for (const { id, name } of items) {
        const problem = nameProblem("a place id", id) ?? nameProblem("a place name", name);
        if (problem) return problem;
      }
      const { made, problem } = await newIssue({ place: items[0].id });
      if (!made) return problem;
      const brief = await provider.load(made.externalId);
      if (brief?.externalId !== made.externalId || brief.key !== made.key)
        return `it loads as ${JSON.stringify(brief)}`;
      return (await provider.accepts?.(brief)) ? "the new issue asks for work" : null;
    });

  await check("the closing keyword names the issue", async () => {
    const line = provider.closingKeyword(fixture.issue);
    return line.includes(fixture.issue.key) || line.includes(fixture.issue.externalId)
      ? null
      : `"${line}" names neither the key nor the id`;
  });

  return checks;
}
