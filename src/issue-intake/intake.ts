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
  issueProviderCursorSteps,
  newerIssueProviderEventHandledSteps,
  retryIssueProviderEventSteps,
  setIssueProviderCursorSteps,
  settleIssueProviderEventSteps,
  type Db,
  type IssueProviderEventOutcome,
  waitForIssueActorSteps,
  type IssueProviderEventRecord,
} from "../db";
import { journal, journalCaught } from "../journal";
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

/** The webhook address of each provider instance is this prefix and the instance name. */
export const ISSUE_WEBHOOK_PREFIX = "/webhooks/issues/";

/** Poll for what webhooks missed this often unless the instance says otherwise. */
export const DEFAULT_ISSUE_POLL_MS = 5 * 60_000;

/** A failing event is tried this many times before core stops. */
export const MAX_EVENT_ATTEMPTS = 5;

const CLAIM_LEASE_MS = 2 * 60_000;
const RETRY_BASE_MS = 30_000;
const NO_ACTOR = "the source named no actor";
/** How long a start that names no actor waits for an event that does. */
const ACTOR_WAIT_MS = 24 * 60 * 60_000;
const MAX_WEBHOOK_BYTES = 1024 * 1024;
const INSTANCE_NAME = /^[a-z][a-z0-9-]*$/;

const readBody = createBodyReader({ slots: 16 });

/** The workspace member who asked for the work. They own it. */
export type IssueWorkOwner = { workspaceId: string; userId: string };

/** A verified start that an authorised member asked for. */
export type IssueStartRequest = Omit<IssueReading, "blockedBy"> & {
  instance: string;
  /** Stable for this start request: the same key must return the same work. */
  eventKey: string;
  closingLine: string;
  blockedBy: readonly IssueBlocker[];
  owner: IssueWorkOwner;
  actor: ResolvedIssueActor;
};

/** An issue as its source shows it now. */
export type IssueReading = {
  issue: IssueRef;
  brief: IssueProviderBrief;
  /** The issues that block this one. Null when the provider doesn't read them. */
  blockedBy: readonly IssueBlocker[] | null;
  /** When Paws began reading the blockers. A close it stored since then may be missing from them. */
  blockersReadAt: number;
  /** The project's lead, when they are a member who may act through this instance. */
  projectLead: IssueWorkOwner | null;
};

/** A blocker, with what its label makes its dependents wait for after it merged. */
export type IssueBlocker = { externalId: string; hold: BlockerHold | null };

/** The issues a source names as blockers, without the closed ones no label keeps. */
export function issueBlockers(dependencies: readonly IssueDependency[]): IssueBlocker[] {
  return dependencies.flatMap((dependency) => {
    if (typeof dependency === "string") return [{ externalId: dependency, hold: null }];
    const hold = blockerLabelHold(workItemSourceLabels(dependency.labels));
    return dependency.closed && hold === null ? [] : [{ externalId: dependency.externalId, hold }];
  });
}

export type IssueStartOutcome = { kind: "started" } | { kind: "refused"; reason: string };

/** The workspace that connected an instance, and how people name the source. */
export type IssueInstall = { workspaceId: string; label: string };

/** What core does with provider events once they are verified, de-duplicated and authorised. */
export type IssueIntakeHandlers = {
  start(request: IssueStartRequest): Promise<IssueStartOutcome>;
  /** `read` loads the issue as it is now. Null means the source no longer shows it. */
  changed(input: {
    instance: string;
    issue: IssueRef;
    occurredAtMs: number;
    read: () => Promise<IssueReading | null>;
  }): Promise<void>;
  closed(input: {
    instance: string;
    issue: IssueRef;
    /** The install the event came through. Null for an instance Paws started with. */
    install: IssueInstall | null;
    outcome: IssueClosedOutcome;
    closedAtMs: number;
  }): Promise<void>;
  /** The source's connection changed. The same change can arrive more than once. */
  connectionChanged(input: { source: string; change: IssueConnectionChange }): Promise<void>;
};

/** Maps a person the provider knows to a workspace member, or null when they may not act. */
export type IssueActorAuthorizer = (
  actor: ResolvedIssueActor,
  event: Pick<IssueProviderEvent, "instance" | "event">,
) => Promise<IssueWorkOwner | null>;

/**
 * Invited people only: the actor's email must belong to an active, unrevoked workspace member.
 * A source that doesn't share the email can't start work.
 */
export function authorizeWorkspaceMemberByEmail(db: Db): IssueActorAuthorizer {
  return async (actor) => {
    if (actor.email === null || actor.email.trim().length === 0) return null;
    const member = await db.run((q) => activeWorkspaceMemberByEmailSteps(q, actor.email!.trim()));
    return member === null ? null : { workspaceId: member.workspaceId, userId: member.userId };
  };
}

/** Where an instance's catch-up position is kept, when it isn't core's own cursor table. */
export type IssueCursorStore = {
  read(): Promise<string | null>;
  write(cursor: string | null): Promise<void>;
};

/** What an instance added while Paws runs brings with it. */
export type IssueInstanceHooks = {
  /** Decides who may act through this instance, in place of the intake's own rule. */
  authorize?: IssueActorAuthorizer;
  linkAccountUrl?: string;
  cursor?: IssueCursorStore;
  install?: IssueInstall;
  /** Keeps that the source removed Paws, so `connection()` refuses from then on. */
  revoked?: (at: number) => Promise<void>;
};

export type IssueIntakeOptions = {
  db: Db;
  providers: readonly IssueProviderInstance[];
  handlers: IssueIntakeHandlers;
  authorize: IssueActorAuthorizer;
  /**
   * Takes what people did in mirrored sessions, from a verified delivery or a poll. It stores them
   * before it returns; a throw makes the source deliver again.
   */
  sessionEvents?: (
    instance: string,
    events: readonly SessionMirrorInboundEvent[],
  ) => Promise<unknown>;
  now?: () => number;
  /** Names this process's claims. */
  owner?: string;
};

export type IssueIntake = ReturnType<typeof createIssueIntake>;

/**
 * The one intake path for issue providers. Each instance gets a webhook address and a catch-up
 * poll; both store verified events, and one worker hands them to core in order per issue.
 * De-duplication, replay handling, authorisation and ownership live here, not in providers.
 */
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
    // A provider can only speak for its own instance; anything else is dropped here.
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
          closeOutcome: event.event === "issue_closed" ? (event.outcome ?? "completed") : null,
          occurredAtMs: event.occurredAtMs,
        })),
        { source, deliveryId, now: now() },
      ),
    );
    return added.length;
  }

  /**
   * Connection changes come before events: they name no person, and a removal must stop the starts
   * beside it. Each step can run twice, and a throw makes the source deliver again.
   */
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
      await options.handlers.connectionChanged({ source: entry.definition.name, change });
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
    // The cursor moves only after the events it covers are stored.
    if (own) await own.write(result.cursor);
    else
      await options.db.transaction((q) =>
        setIssueProviderCursorSteps(q, instance, result.cursor, now()),
      );
    if (added > 0) wake().catch((error: unknown) => journalCaught(error, "issueIntake.wake", null));
    return added;
  }

  function schedulePoll(entry: IssueProviderInstance, delayMs: number) {
    // An instance that was removed or replaced since the timer was set polls no more.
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

  async function dispatch(
    entry: IssueProviderInstance,
    record: IssueProviderEventRecord,
  ): Promise<{ outcome: IssueProviderEventOutcome; reason?: string }> {
    const provider = entry.provider;
    const issue: IssueRef = {
      provider: entry.definition.name,
      externalId: record.externalId,
      key: record.key ?? record.externalId,
    };
    const authorize = hooks.get(entry.instance)?.authorize ?? options.authorize;
    const read = async (): Promise<IssueReading | null> => {
      const brief = await provider.load(record.externalId);
      if (brief === null) return null;
      const blockersReadAt = now();
      const blockers = provider.dependencies
        ? await provider.dependencies(record.externalId)
        : null;
      const lead = brief.projectLead
        ? await provider.resolveActor({ id: brief.projectLead })
        : null;
      return {
        issue: { ...issue, key: brief.key, ...(brief.url ? { url: brief.url } : {}) },
        brief,
        blockedBy: blockers && issueBlockers(blockers),
        blockersReadAt,
        projectLead: lead
          ? await authorize(lead, { instance: entry.instance, event: record.event })
          : null,
      };
    };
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
      return { outcome: "handled" };
    }
    const connection = await provider.connection();
    if (!connection.connected) return { outcome: "refused", reason: "not connected" };
    if (record.actorId === null) return { outcome: "refused", reason: NO_ACTOR };
    const actor = await provider.resolveActor({ id: record.actorId });
    if (actor === null) return { outcome: "refused", reason: "the source doesn't know the actor" };
    const ownerOfWork = await authorize(actor, {
      instance: entry.instance,
      event: record.event,
    });
    if (ownerOfWork === null) {
      const url = hooks.get(entry.instance)?.linkAccountUrl;
      const title = "Paws could not start work. Link your tracker in Settings › Your account.";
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
    if (!isIssueKey(reading.issue.key))
      return { outcome: "refused", reason: "The source returned an unsafe issue key." };
    const closingLine = provider.closingKeyword({
      externalId: reading.issue.externalId,
      key: reading.issue.key,
    });
    if (
      !isClosingLine(closingLine) ||
      (!closingLine.includes(reading.issue.key) && !closingLine.includes(reading.issue.externalId))
    )
      return { outcome: "refused", reason: "The source returned an invalid closing line." };
    const started = await options.handlers.start({
      ...reading,
      closingLine,
      blockedBy: reading.blockedBy ?? [],
      instance: entry.instance,
      eventKey: record.dedupeKey,
      owner: ownerOfWork,
      actor,
    });
    if (started.kind === "refused") return { outcome: "refused", reason: started.reason };
    return { outcome: "handled" };
  }

  async function handleOne(record: IssueProviderEventRecord): Promise<void> {
    const settle = (outcome: IssueProviderEventOutcome, error?: string) =>
      options.db.transaction((q) =>
        settleIssueProviderEventSteps(q, record.dedupeKey, {
          owner,
          outcome,
          now: now(),
          ...(error === undefined ? {} : { error }),
        }),
      );
    const entry = instances.get(record.instance);
    if (entry === undefined) {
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

  /** Hand every claimable stored event to core, one at a time. */
  async function drain(): Promise<void> {
    for (;;) {
      const record = await options.db.transaction((q) =>
        claimNextIssueProviderEventSteps(q, { owner, now: now(), leaseMs: CLAIM_LEASE_MS }),
      );
      if (record === null) return;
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
        // Another delivery may have arrived while this pass ran.
        if (!again || stopped) break;
      }
    })().finally(() => {
      draining = null;
    });
    return draining;
  }

  return {
    /** The instance names that have a webhook address. */
    instances: () => [...instances.keys()],
    provider(instance: string): IssueProvider | undefined {
      return instances.get(instance)?.provider;
    },
    /**
     * Add an instance while Paws runs, as when a workspace connects a source. It gets its webhook
     * address at once and its first catch-up poll when the intake is running.
     */
    register(entry: IssueProviderInstance, instanceHooks: IssueInstanceHooks = {}) {
      add(entry);
      hooks.set(entry.instance, instanceHooks);
      if (running) {
        schedulePoll(entry, 0);
        wake().catch((error: unknown) => journalCaught(error, "issueIntake.wake", null));
      }
    },
    /** Remove an instance. Its webhook address answers 404 and its stored events are refused. */
    unregister(instance: string) {
      instances.delete(instance);
      hooks.delete(instance);
      const timer = timers.get(instance);
      if (timer !== undefined) clearTimeout(timer);
      timers.delete(instance);
    },
    /** For `POST /webhooks/issues/<instance>`. Fails closed: an unverified body gets 401. */
    handleWebhook,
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
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      await draining;
    },
  };
}

/** The instance a webhook path names, or null when it isn't an issue webhook path. */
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
    Number.isFinite(event.occurredAtMs)
  );
}
