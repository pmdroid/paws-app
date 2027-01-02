import {
  isIssueKey,
  isClosingLine,
  blockerLabelHold,
  workItemSourceLabels,
  type BlockerHold,
  type IssueClosedOutcome,
  type IssueRef,
} from "../core";
import {
  activeWorkspaceMemberByEmailSteps,
  claimNextIssueProviderEventSteps,
  commitIssueProviderEventsSteps,
  dashboardStart,
  DELEGATION_REFUSAL,
  issueMadeHereSteps,
  issueProviderCursorSteps,
  nextIssueProviderAttemptSteps,
  newerIssueProviderEventHandledSteps,
  retryIssueProviderEventSteps,
  setIssueProviderCursorSteps,
  settleIssueProviderEventSteps,
  type Db,
  type IssueProviderEventOutcome,
  waitForIssueActorSteps,
  deferIssueProviderEventSteps,
  type IssueProviderEventRecord,
} from "../db";
import { journal, journalCaught } from "../journal";
import { blockerKeyProblem } from "../plugins";
import type {
  IssueConnectionChange,
  IssueProvider,
  IssueDependency,
  IssueProviderBrief,
  IssueProviderEvent,
  IssueProviderInstance,
  ResolvedIssueActor,
  SessionMirrorInboundEvent,
} from "../plugins";
import { createBodyReader } from "../webhook-body";

export const ISSUE_WEBHOOK_PREFIX = "/webhooks/issues/";

/* Why: Poll for what webhooks missed this often unless the instance says otherwise. */
export const DEFAULT_ISSUE_POLL_MS = 5 * 60_000;

/* Invariant: A failing event is tried this many times before core stops. */
export const MAX_EVENT_ATTEMPTS = 5;

const CLAIM_LEASE_MS = 2 * 60_000;
const SOURCE_WAIT_MS = 60_000;
const RETRY_BASE_MS = 30_000;
const NO_ACTOR = "the source named no actor";
const ACTOR_WAIT_MS = 24 * 60 * 60_000;
const MAX_WEBHOOK_BYTES = 1024 * 1024;
const INSTANCE_NAME = /^[a-z][a-z0-9-]*$/;

const readBody = createBodyReader({ slots: 16 });

export type IssueWorkOwner = { workspaceId: string; userId: string };

export type IssueStartRequest = Omit<IssueReading, "blockedBy"> & {
  instance: string;
  /* Invariant: Stable for this start request: the same key must return the same work. */
  eventKey: string;
  closingLine: string;
  repository?: string;
  blockedBy: readonly IssueBlocker[];
  owner: IssueWorkOwner;
  actor: ResolvedIssueActor;
  children?: readonly (IssueReading & {
    closingLine: string;
    blockedBy: readonly IssueBlocker[];
  })[];
};

type IssueStartContent = Omit<IssueStartRequest, "eventKey" | "owner" | "actor">;

export type IssueReading = {
  issue: IssueRef;
  brief: IssueProviderBrief;
  blockedBy: readonly IssueBlocker[] | null;
  blockersReadAt: number;
  projectLead: IssueWorkOwner | null;
};

export type IssueBlocker = { externalId: string; key?: string; hold: BlockerHold | null };

/* Invariant: The issues a source names as blockers, without the closed ones no label keeps. */
export function issueBlockers(dependencies: readonly IssueDependency[]): IssueBlocker[] {
  return dependencies.flatMap((dependency) => {
    if (typeof dependency === "string") return [{ externalId: dependency, hold: null }];
    const hold = blockerLabelHold(workItemSourceLabels(dependency.labels));
    if (dependency.closed && hold === null) return [];
    const key = blockerKeyProblem(dependency.key) === null ? dependency.key?.trim() : undefined;
    return [{ externalId: dependency.externalId, ...(key ? { key } : {}), hold }];
  });
}

export type IssueStartOutcome =
  | { kind: "started" }
  /* Invariant: The work waits for a yes in Paws, and `url` is where to give it. */
  | { kind: "waits"; url: string | null }
  /* Invariant: `url` is there when the issue itself has to say the reason. */
  | { kind: "refused"; reason: string; url?: string | null };

export type IssueInstall = { workspaceId: string; label: string };

export type IssueIntakeHandlers = {
  start(request: IssueStartRequest): Promise<IssueStartOutcome>;
  changed(input: {
    instance: string;
    issue: IssueRef;
    occurredAtMs: number;
    read: () => Promise<IssueReading | null>;
  }): Promise<void>;
  closed(input: {
    instance: string;
    issue: IssueRef;
    install: IssueInstall | null;
    outcome: IssueClosedOutcome;
    closedAtMs: number;
  }): Promise<void>;
};

export type IssueActorAuthorizer = (
  actor: ResolvedIssueActor,
  event: Pick<IssueProviderEvent, "instance" | "event">,
) => Promise<IssueWorkOwner | null>;

/* Invariant: Invited people only: the actor's email must belong to an active, unrevoked workspace member. A source that doesn't share the email can't start work. */
export function authorizeWorkspaceMemberByEmail(db: Db): IssueActorAuthorizer {
  return async (actor) => {
    if (actor.email === null || actor.email.trim().length === 0) return null;
    const member = await db.run((q) => activeWorkspaceMemberByEmailSteps(q, actor.email!.trim()));
    return member === null ? null : { workspaceId: member.workspaceId, userId: member.userId };
  };
}

export type IssueCursorStore = {
  read(): Promise<string | null>;
  write(cursor: string | null): Promise<void>;
};

export type IssueInstanceHooks = {
  active?: () => Promise<boolean>;
  authorize?: IssueActorAuthorizer;
  linkAccountUrl?: string;
  cursor?: IssueCursorStore;
  install?: IssueInstall;
  repository?: string;
  revoked?: (at: number) => Promise<void>;
};

export type IssueIntakeOptions = {
  db: Db;
  providers: readonly IssueProviderInstance[];
  handlers: IssueIntakeHandlers;
  authorize: IssueActorAuthorizer;
  /* Invariant: Takes what people did in mirrored sessions, from a verified delivery or a poll. It stores them before it returns; a throw makes the source deliver again. */
  sessionEvents?: (
    instance: string,
    events: readonly SessionMirrorInboundEvent[],
  ) => Promise<unknown>;
  /* Why: A connected source whose plugin isn't running comes back once an admin installs it, so its events wait. */
  awaitsSource?: (instance: string) => Promise<boolean>;
  now?: () => number;
  owner?: string;
};

export type IssueIntake = ReturnType<typeof createIssueIntake>;

export function createIssueIntake(options: IssueIntakeOptions) {
  const now = options.now ?? Date.now;
  const owner = options.owner ?? `issue-intake:${crypto.randomUUID()}`;
  const instances = new Map<string, IssueProviderInstance>();
  const hooks = new Map<string, IssueInstanceHooks>();
  function add(entry: IssueProviderInstance) {
    if (!INSTANCE_NAME.test(entry.instance))
      throw new Error(`Issue provider instance "${entry.instance}" has an invalid name.`);
    if (entry.definition.kind !== "issue-provider")
      throw new Error(`Plugin "${entry.definition.name}" is not an issue provider.`);
    if (instances.has(entry.instance))
      throw new Error(`Duplicate issue provider instance "${entry.instance}".`);
    instances.set(entry.instance, entry);
  }
  for (const entry of options.providers) add(entry);
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  let draining: Promise<void> | null = null;
  let again = false;
  let stopped = false;
  let running = false;

  async function commit(
    instance: string,
    events: readonly IssueProviderEvent[],
    source: "webhook" | "poll",
    deliveryId: string | null,
  ): Promise<number> {
    const own = events.filter((event) => event.instance === instance && validEvent(event));
    if (own.length < events.length)
      journal(
        `issue intake dropped ${events.length - own.length} malformed event(s) from ${instance}`,
      );
    const added = await options.db.transaction((q) =>
      commitIssueProviderEventsSteps(
        q,
        own.map((event) => ({
          instance,
          eventId: event.eventId,
          externalId: event.externalId,
          key: event.key,
          event: event.event,
          actorId: event.actor?.id ?? null,
          notBeforeMs: event.notBeforeMs,
          closeOutcome: event.event === "issue_closed" ? (event.outcome ?? "completed") : null,
          occurredAtMs: event.occurredAtMs,
        })),
        { source, deliveryId, now: now() },
      ),
    );
    return added.length;
  }

  /* Invariant: Connection changes come before events: they name no person, and a removal must stop the starts beside it. Each step can run twice, and a throw makes the source deliver again. */
  async function connectionChanges(
    entry: IssueProviderInstance,
    changes: readonly IssueConnectionChange[] = [],
  ): Promise<IssueProviderEvent[]> {
    const reload: IssueProviderEvent[] = [];
    for (const change of changes) {
      if (change.instance !== entry.instance || !validChange(change)) {
        journal(`issue intake dropped a malformed connection change from ${entry.instance}`);
        continue;
      }
      if (change.change === "revoked")
        await hooks.get(entry.instance)?.revoked?.(change.occurredAtMs);
      if (change.change === "notification" && change.externalId)
        reload.push({
          instance: entry.instance,
          eventId: change.eventId,
          externalId: change.externalId,
          key: null,
          event: "issue_changed",
          actor: null,
          occurredAtMs: change.occurredAtMs,
        });
    }
    return reload;
  }

  async function handleWebhook(instance: string, request: Request): Promise<Response> {
    const entry = instances.get(instance);
    if (entry === undefined) return new Response("not found", { status: 404 });
    const connection = await entry.provider.connection();
    if (!connection.connected)
      return Response.json(
        { ok: false, reason: "not_connected", detail: connection.reason },
        { status: 503 },
      );
    const bytes = await readBody(request, MAX_WEBHOOK_BYTES);
    if (bytes instanceof Response) return bytes;
    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => {
      headers[name.toLowerCase()] = value;
    });
    let result;
    try {
      result = await entry.provider.webhook({
        headers,
        body: new Uint8Array(bytes),
        receivedAtMs: now(),
      });
    } catch (error) {
      journalCaught(error, "issueIntake.webhook", null);
      return Response.json({ ok: false, reason: "provider_error" }, { status: 500 });
    }
    if (!result.verified)
      return Response.json(
        { ok: false, reason: result.reason },
        { status: result.reason === "bad_payload" ? 400 : 401 },
      );
    const reload = await connectionChanges(entry, result.connectionChanges);
    const events = [...result.events, ...reload];
    const added = await commit(instance, events, "webhook", result.deliveryId);
    if (result.sessionEvents?.length) await options.sessionEvents?.(instance, result.sessionEvents);
    if (added > 0) wake().catch((error: unknown) => journalCaught(error, "issueIntake.wake", null));
    return Response.json({ ok: true, events: events.length, added });
  }

  async function pollOnce(instance: string): Promise<number> {
    const entry = instances.get(instance);
    if (entry === undefined) throw new Error(`Unknown issue provider instance "${instance}".`);
    if (!(await entry.provider.connection()).connected) return 0;
    const own = hooks.get(instance)?.cursor;
    const cursor = own
      ? await own.read()
      : ((await options.db.run((q) => issueProviderCursorSteps(q, instance)))?.cursor ?? null);
    const result = await entry.provider.poll(cursor);
    const reload = await connectionChanges(entry, result.connectionChanges);
    const added = await commit(instance, [...result.events, ...reload], "poll", null);
    if (result.sessionEvents?.length) await options.sessionEvents?.(instance, result.sessionEvents);
    if (own) await own.write(result.cursor);
    else
      await options.db.transaction((q) =>
        setIssueProviderCursorSteps(q, instance, result.cursor, now()),
      );
    if (added > 0) wake().catch((error: unknown) => journalCaught(error, "issueIntake.wake", null));
    return added;
  }

  function schedulePoll(entry: IssueProviderInstance, delayMs: number) {
    if (stopped || instances.get(entry.instance) !== entry) return;
    const timer = setTimeout(() => {
      if (instances.get(entry.instance) !== entry) return;
      const poll = async () => {
        try {
          await pollOnce(entry.instance);
        } finally {
          schedulePoll(entry, entry.pollIntervalMs ?? DEFAULT_ISSUE_POLL_MS);
        }
      };
      poll().catch((error: unknown) => journalCaught(error, "issueIntake.poll", null));
    }, delayMs);
    timer.unref?.();
    timers.set(entry.instance, timer);
  }

  async function readIssue(
    entry: IssueProviderInstance,
    issue: IssueRef,
    event: IssueProviderEvent["event"],
  ): Promise<IssueReading | null> {
    const { provider, instance } = entry;
    const brief = await provider.load(issue.externalId);
    if (brief === null) return null;
    const blockersReadAt = now();
    const blockers = provider.dependencies ? await provider.dependencies(issue.externalId) : null;
    const lead = brief.projectLead ? await provider.resolveActor({ id: brief.projectLead }) : null;
    const authorize = hooks.get(instance)?.authorize ?? options.authorize;
    return {
      issue: { ...issue, key: brief.key, ...(brief.url ? { url: brief.url } : {}) },
      brief,
      blockedBy: blockers && issueBlockers(blockers),
      blockersReadAt,
      projectLead: lead ? await authorize(lead, { instance, event }) : null,
    };
  }

  /* Invariant: Everything a start takes from its source. An event and a fresh start in Paws read it the same way. */
  async function readStart(
    entry: IssueProviderInstance,
    reading: IssueReading,
  ): Promise<{ kind: "ready"; content: IssueStartContent } | { kind: "refused"; reason: string }> {
    const { provider } = entry;
    const { externalId } = reading.issue;
    const refused = (reason: string) => ({ kind: "refused", reason }) as const;
    const repository = hooks.get(entry.instance)?.repository;
    function closing(item: IssueReading) {
      if (!isIssueKey(item.issue.key)) return null;
      const line = provider.closingKeyword({
        externalId: item.issue.externalId,
        key: item.issue.key,
      });
      return isClosingLine(line) &&
        (line.includes(item.issue.key) || line.includes(item.issue.externalId))
        ? line
        : null;
    }
    const closingLine = closing(reading);
    if (!closingLine)
      return refused(
        isIssueKey(reading.issue.key)
          ? "The source returned an invalid closing line."
          : "The source returned an unsafe issue key.",
      );
    const ids = reading.brief.openChildIds ?? [];
    if (ids.length > 25) return refused("Paws can start at most 25 open sub-issues at once.");
    if (ids.includes(externalId) || new Set(ids).size !== ids.length)
      return refused("The source repeated an issue in the group.");
    const children = [];
    for (const id of ids) {
      const child = await readIssue(
        entry,
        { provider: reading.issue.provider, externalId: id, key: id },
        "start_requested",
      );
      const line = child && closing(child);
      if (!child || !line || child.brief.externalId !== id)
        return refused("Paws could not read a valid sub-issue.");
      const teamId = child.brief.team?.id;
      if (
        teamId !== reading.brief.team?.id &&
        (!teamId || !reading.brief.team?.id || (await provider.canReadTeam?.(teamId)) !== true)
      )
        return refused("Paws could not verify access to the sub-issue’s team.");
      children.push({ ...child, blockedBy: child.blockedBy ?? [], closingLine: line });
    }
    const pending = new Map(children.map((child) => [child.issue.externalId, child.blockedBy]));
    while (pending.size) {
      const ready = [...pending].find(([, deps]) =>
        deps.every((dep) => !pending.has(dep.externalId) && dep.externalId !== externalId),
      );
      if (!ready) return refused("The sub-issues have circular blockers.");
      pending.delete(ready[0]);
    }
    return {
      kind: "ready",
      content: {
        ...(repository ? { repository } : {}),
        ...reading,
        closingLine,
        ...(children.length ? { children } : {}),
        blockedBy: reading.blockedBy ?? [],
        instance: entry.instance,
      },
    };
  }

  /* Invariant: The issue of finished work, read for a fresh start in Paws. Refused where the source wouldn't start work on it either. */
  async function freshIssue(work: {
    instance: string;
    issue: IssueRef;
    workspaceId: string;
    repository: string | null;
  }): Promise<
    Awaited<ReturnType<typeof readStart>> | { kind: "not_connected" } | { kind: "not_accepted" }
  > {
    const entry = [...instances.values()].find((candidate) => {
      const own = hooks.get(candidate.instance);
      if (candidate.definition.name !== work.issue.provider) return false;
      if (own?.install && own.install.workspaceId !== work.workspaceId) return false;
      // Why: A repository connected again gets a new instance, and its issues stay the same.
      return (
        candidate.instance === work.instance ||
        (own?.repository !== undefined &&
          own.repository.toLowerCase() === work.repository?.toLowerCase())
      );
    });
    if (entry === undefined || (await hooks.get(entry.instance)?.active?.()) === false)
      return { kind: "not_connected" };
    const { provider } = entry;
    if (!(await provider.connection()).connected) return { kind: "not_connected" };
    const reading = await readIssue(entry, work.issue, "start_requested");
    if (reading === null) return { kind: "not_accepted" };
    const madeHere = await options.db.run((q) => issueMadeHereSteps(q, work.issue));
    if (!madeHere && (await provider.accepts?.(reading.brief)) === false)
      return { kind: "not_accepted" };
    return readStart(entry, reading);
  }

  /* Invariant: The issue that Paws just made for its own work. Nobody assigned it, so the source isn't asked whether it accepts the work. */
  async function newIssue(made: {
    instance: string;
    issue: IssueRef;
  }): Promise<
    Awaited<ReturnType<typeof readStart>> | { kind: "not_connected" } | { kind: "not_accepted" }
  > {
    const entry = instances.get(made.instance);
    if (!entry || (await hooks.get(entry.instance)?.active?.()) === false)
      return { kind: "not_connected" };
    const reading = await readIssue(entry, made.issue, "start_requested");
    return reading ? readStart(entry, reading) : { kind: "not_accepted" };
  }

  async function dispatch(
    entry: IssueProviderInstance,
    record: IssueProviderEventRecord,
  ): Promise<{ outcome: IssueProviderEventOutcome; reason?: string }> {
    const active = hooks.get(entry.instance)?.active;
    if (active && !(await active()))
      return { outcome: "refused", reason: "The installation has changed." };
    const provider = entry.provider;
    const issue: IssueRef = {
      provider: entry.definition.name,
      externalId: record.externalId,
      key: record.key ?? record.externalId,
    };
    const authorize = hooks.get(entry.instance)?.authorize ?? options.authorize;
    const read = () => readIssue(entry, issue, record.event);
    if (record.event === "issue_changed") {
      await options.handlers.changed({
        instance: entry.instance,
        issue,
        occurredAtMs: record.occurredAtMs,
        read,
      });
      return { outcome: "handled" };
    }
    if (record.event === "issue_closed") {
      await options.handlers.closed({
        instance: entry.instance,
        issue,
        install: hooks.get(entry.instance)?.install ?? null,
        outcome: record.closeOutcome ?? "completed",
        closedAtMs: record.occurredAtMs,
      });
      await provider.closeHandled?.(record.externalId, record.occurredAtMs);
      return { outcome: "handled" };
    }
    const connection = await provider.connection();
    if (!connection.connected) return { outcome: "refused", reason: "not connected" };
    if (record.actorId === null) return { outcome: "refused", reason: NO_ACTOR };
    if (
      provider.startAllowed &&
      !dashboardStart(record) &&
      !(await provider.startAllowed(record.externalId, {
        eventId: record.eventId,
        occurredAtMs: record.occurredAtMs,
        finalAttempt: record.attempts + 1 >= MAX_EVENT_ATTEMPTS,
      }))
    )
      return { outcome: "refused", reason: DELEGATION_REFUSAL };
    const actor = await provider.resolveActor({ id: record.actorId });
    if (actor === null) return { outcome: "refused", reason: "the source doesn't know the actor" };
    const ownerOfWork = await authorize(actor, {
      instance: entry.instance,
      event: record.event,
    });
    if (ownerOfWork === null) {
      const url = hooks.get(entry.instance)?.linkAccountUrl;
      const title = "Paws could not start work. Link your tracker in Settings › Connections.";
      if (url)
        await provider
          .postSessionLink(record.externalId, { url, title })
          .catch((error) => journalCaught(error, "issueIntake.linkAccount", null));
      return {
        outcome: "refused",
        reason: url ? title : "the actor isn't an invited workspace member",
      };
    }
    const reading = await read();
    if (reading === null) return { outcome: "refused", reason: "the issue can't be read" };
    // Why: `startAllowed` already answered this, with its own rule for a source that doesn't answer.
    if (!provider.startAllowed && (await provider.accepts?.(reading.brief)) === false)
      return { outcome: "refused", reason: "the issue doesn't ask Paws for work" };
    const ready = await readStart(entry, reading);
    if (ready.kind === "refused") return { outcome: "refused", reason: ready.reason };
    if (
      provider.prepareStart &&
      !(await provider.prepareStart(record.externalId, record.eventId, record.occurredAtMs))
    )
      return { outcome: "refused", reason: "The start is no longer needed." };
    const started = await options.handlers.start({
      ...ready.content,
      eventKey: record.dedupeKey,
      owner: ownerOfWork,
      actor,
    });
    const say = (url: string, title: string) =>
      provider
        .postSessionLink(record.externalId, { url, title })
        .catch((error) => journalCaught(error, "issueIntake.say", null));
    if (started.kind === "refused") {
      // Why: A tracker shows one link for each address, so every reason has an address of its own.
      if (started.url)
        await say(`${started.url}#${Bun.hash(started.reason).toString(36)}`, started.reason);
      return { outcome: "refused", reason: started.reason };
    }
    if (started.kind === "waits" && started.url)
      await say(started.url, "This waits for a yes in Paws.");
    return { outcome: "handled" };
  }

  async function handleOne(record: IssueProviderEventRecord): Promise<void> {
    const settle = (outcome: IssueProviderEventOutcome, error?: string) =>
      options.db.transaction((q) =>
        settleIssueProviderEventSteps(q, record.dedupeKey, {
          dashboard: dashboardStart(record),
          owner,
          outcome,
          now: now(),
          ...(error === undefined ? {} : { error }),
        }),
      );
    const entry = instances.get(record.instance);
    if (entry === undefined) {
      if (await options.awaitsSource?.(record.instance)) {
        await options.db.transaction((q) =>
          deferIssueProviderEventSteps(q, record.dedupeKey, {
            owner,
            until: now() + SOURCE_WAIT_MS,
            reason: "The source isn't running.",
          }),
        );
        return;
      }
      await settle("refused", "no provider is installed under this instance");
      return;
    }
    if (await options.db.run((q) => newerIssueProviderEventHandledSteps(q, record))) {
      journal(`issue intake skipped stale ${record.event} ${record.dedupeKey}`);
      await settle("stale");
      return;
    }
    if (record.event === "start_requested" && record.actorId === null) {
      const until = record.receivedAt + ACTOR_WAIT_MS;
      if (now() < until) {
        await options.db.transaction((q) =>
          waitForIssueActorSteps(q, record.dedupeKey, { owner, until, reason: NO_ACTOR }),
        );
        return;
      }
    }
    try {
      const { outcome, reason } = await dispatch(entry, record);
      if (reason !== undefined)
        journal(`issue intake ${outcome} ${record.event} ${record.dedupeKey}: ${reason}`);
      await settle(outcome, reason);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      journalCaught(error, "issueIntake.dispatch", null);
      const result = await options.db.transaction((q) =>
        retryIssueProviderEventSteps(q, record.dedupeKey, {
          owner,
          error: message,
          nextAttemptAt: now() + RETRY_BASE_MS * 2 ** record.attempts,
          maxAttempts: MAX_EVENT_ATTEMPTS,
          now: now(),
        }),
      );
      if (result === "failed")
        journal(`issue intake stopped trying ${record.event} ${record.dedupeKey}: ${message}`);
    }
  }

  async function drain(): Promise<void> {
    for (;;) {
      // Why: Sources stop together with intake, so a later event would find none.
      if (stopped) return;
      const checkedAt = now();
      const record = await options.db.transaction((q) =>
        claimNextIssueProviderEventSteps(q, { owner, now: checkedAt, leaseMs: CLAIM_LEASE_MS }),
      );
      if (record === null) {
        // Why: Empty polls never wake intake. Rebuild the timer from durable events after a restart.
        if (!running) return;
        const next = await options.db.run((q) => nextIssueProviderAttemptSteps(q, checkedAt));
        clearTimeout(scheduled);
        if (running && next !== null) {
          scheduled = setTimeout(
            () => {
              wake().catch((error) => journalCaught(error, "issueIntake.scheduled", null));
            },
            Math.min(2_147_483_647, Math.max(0, next - now())),
          );
          scheduled.unref?.();
        }
        return;
      }
      await handleOne(record);
    }
  }

  function wake(): Promise<void> {
    if (draining) {
      again = true;
      return draining;
    }
    draining = (async () => {
      for (;;) {
        again = false;
        await drain().catch((error: unknown) => journalCaught(error, "issueIntake.drain", null));
        if (!again || stopped) break;
      }
    })().finally(() => {
      draining = null;
    });
    return draining;
  }

  return {
    instances: () => [...instances.keys()],
    provider(instance: string): IssueProvider | undefined {
      return instances.get(instance)?.provider;
    },
    /* Why: The sources that each take the issues of one repository of this workspace. */
    repositorySources: (workspaceId: string) =>
      [...instances.values()].flatMap(({ instance, provider }) => {
        const own = hooks.get(instance);
        return own?.repository !== undefined && own.install?.workspaceId === workspaceId
          ? [
              {
                instance,
                provider,
                repository: own.repository,
                active: async () => (await own.active?.()) !== false,
              },
            ]
          : [];
      }),
    register(entry: IssueProviderInstance, instanceHooks: IssueInstanceHooks = {}) {
      add(entry);
      hooks.set(entry.instance, instanceHooks);
      if (running) {
        schedulePoll(entry, 0);
        wake().catch((error: unknown) => journalCaught(error, "issueIntake.wake", null));
      }
    },
    unregister(instance: string) {
      instances.delete(instance);
      hooks.delete(instance);
      const timer = timers.get(instance);
      if (timer !== undefined) clearTimeout(timer);
      timers.delete(instance);
    },
    handleWebhook,
    freshIssue,
    newIssue,
    pollOnce,
    drain: wake,
    start() {
      stopped = false;
      running = true;
      for (const entry of instances.values()) schedulePoll(entry, 0);
      wake().catch((error: unknown) => journalCaught(error, "issueIntake.wake", null));
    },
    async stop() {
      stopped = true;
      running = false;
      clearTimeout(scheduled);
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      await draining;
    },
  };
}

export function issueWebhookInstance(path: string): string | null {
  if (!path.startsWith(ISSUE_WEBHOOK_PREFIX)) return null;
  const instance = path.slice(ISSUE_WEBHOOK_PREFIX.length);
  return INSTANCE_NAME.test(instance) ? instance : null;
}

function validChange(change: IssueConnectionChange): boolean {
  return (
    typeof change.eventId === "string" &&
    change.eventId.length > 0 &&
    ["revoked", "access_changed", "notification"].includes(change.change) &&
    Number.isFinite(change.occurredAtMs)
  );
}

function validEvent(event: IssueProviderEvent): boolean {
  return (
    typeof event.eventId === "string" &&
    event.eventId.length > 0 &&
    typeof event.externalId === "string" &&
    event.externalId.length > 0 &&
    ["start_requested", "issue_changed", "issue_closed"].includes(event.event) &&
    (event.notBeforeMs === undefined ||
      (event.event === "start_requested" && Number.isSafeInteger(event.notBeforeMs))) &&
    Number.isFinite(event.occurredAtMs)
  );
}
