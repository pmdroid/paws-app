import { createFindingIssueAdapter, type FindingIssueAdapter } from "./finding-group-issues";
import {
  createLinearImprovementDelivery,
  createLinearImprovementIssueLookup,
  type ImprovementLinear,
} from "./improvement-issues";
import { IN_FLIGHT_ITEM_STATES, type LinearCommand } from "../core";
import { listenForNotify, sessionHasItemInStates, type Db } from "../db";
import { journalCaught } from "../journal";
import type { TrackerAdapter, TrackerRequestOptions } from "./adapter";
import { createIntakePollSource } from "./catchup";
import type { AcceptedLinearEvent } from "./events";
import { createLinearFileTransfer, type LinearFileTransfer } from "./files";
import { callerClient, createLinearClient, defaultCallerClient } from "./graphql";
import {
  createLinearLedger,
  type LinearLedger,
  type LinearSharedBudget,
  type LinearUsage,
} from "./budget";
import { createInboxStore } from "./inbox";
import {
  createLinearIntake,
  intakePollMs,
  wakeIntakeOnInsert,
  type IntakeQueue,
} from "./intake-queue";
import {
  createLinearAuth,
  readLinearEnv,
  type EnvSource,
  type FetchLike,
  type LinearAuth,
  type LinearClientRead,
} from "./oauth";
import {
  CATCH_UP_CURSOR,
  persistStopCommand,
  startCatchUpPoller,
  type CatchUpPoller,
} from "./poller";
import { createLinearTracker } from "./tracker";
import { createSessionStarter } from "./start-session";
import type { LinearWebhookDeps } from "./webhook";
import { createLinearAccessReads, type LinearAccessReads } from "./access";
import { createLinearIssueLifecycle, type LinearIssueLifecycle } from "./issue-lifecycle";
import type { IssueStartReads } from "./issue-start";
import { createLinearMembershipReads, type LinearMembershipReads } from "./membership";
import { createLinearIssueDelegation } from "./issue-delegation";
import { createHootIssueTracker } from "./hoot-issues";

export type LinearRunning = {
  catchUp: () => Promise<void>;
  pollDue: () => Promise<void>;
  stop: () => Promise<void>;
};

export type OpenLinear = {
  hootIssues: ReturnType<typeof createHootIssueTracker> | null;
  findingIssues: FindingIssueAdapter | null;
  improvementIssues: ReturnType<typeof createLinearImprovementIssueLookup> | null;
  issueDelegation: ReturnType<typeof createLinearIssueDelegation> | null;
  improvementDelivery: ImprovementLinear | null;
  memberships: LinearMembershipReads | null;
  webhook: LinearWebhookDeps;
  tracker: TrackerAdapter | null;
  startSession: ReturnType<typeof createSessionStarter> | null;
  files: LinearFileTransfer | null;
  access: LinearAccessReads | null;
  issueLifecycle: LinearIssueLifecycle | null;
  usage(): Promise<LinearUsage>;
  start(): Promise<LinearRunning>;
};

/**
 * Build the inbox and tracker. Call `start` to poll Linear.
 */
export async function openLinear(options: {
  db: Db;
  store: Db;
  secretsDir: string;
  env: EnvSource;
  signal?: AbortSignal;
  isAuthorized?: () => Promise<boolean>;
  onReconnect?: (error: Error) => void;
  followUp?: (
    event: AcceptedLinearEvent,
    tracker: TrackerAdapter | null,
    enriched?: true,
  ) => Promise<void | boolean>;
  cancelWebhookIntake?: (sessionId: string) => Promise<void>;
  beforeAcknowledgement?: (
    event: AcceptedLinearEvent,
    request?: TrackerRequestOptions,
  ) => Promise<boolean>;
  beforeEvent?: (
    event: AcceptedLinearEvent,
    request?: TrackerRequestOptions,
    enrich?: true,
  ) => Promise<boolean>;
  progressReporter?: (event: AcceptedLinearEvent) => TrackerAdapter["postProgress"];
  /**
   * True when another path owns the event, such as a session the Linear plugin started. The old
   * path then leaves the event alone, whether it came from a webhook or the catch-up read.
   */
  ownedElsewhere?: (event: AcceptedLinearEvent) => Promise<boolean>;
  consume?: boolean;
  /** Applies `{ type: 'stop' }`. Default enqueues the command job for the loop to drain. */
  submitCommand?: (command: LinearCommand) => Promise<void>;
  countItemRequest?: (itemId: string, caller: string) => void | Promise<void>;
  budget?: LinearSharedBudget;
  fetch?: FetchLike;
  client?: LinearClientRead;
}): Promise<OpenLinear> {
  const stopping = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, stopping.signal])
    : stopping.signal;
  const settings = readLinearEnv(options.env);
  const store = createInboxStore(options.store);
  const accessAllowed = options.isAuthorized ?? (async () => true);
  const auth = await createLinearAuth({
    db: options.db,
    secretsDir: options.secretsDir,
    clientId: settings.clientId,
    clientSecret: settings.clientSecret,
    ...(options.client ? { client: options.client } : {}),
    bootstrapAccessToken: settings.accessToken,
    bootstrapRefreshToken: settings.refreshToken,
    isAuthorized: accessAllowed,
    onReconnect: options.onReconnect,
    fetch: options.fetch,
  });
  const ledger = createLinearLedger({
    countItem: options.countItemRequest,
    shared: options.budget,
  });
  const client = (await auth.hasToken())
    ? createLinearClient({ auth, fetch: options.fetch, ledger })
    : null;
  const starts: IssueStartReads = new Map();
  const tracker = client === null ? null : createLinearTracker(client, starts);
  const files =
    client === null
      ? null
      : createLinearFileTransfer({
          client: defaultCallerClient(client, "file-transfer"),
          auth,
          fetch: options.fetch,
          // Closeout videos embed in Linear up to 50 MB.
          maxBytes: 50 * 1024 * 1024,
        });
  const intake =
    tracker === null && options.beforeEvent === undefined
      ? undefined
      : createLinearIntake({
          store,
          tracker,
          followUp: options.followUp,
          beforeEvent: options.beforeEvent,
          ownedElsewhere: options.ownedElsewhere,
          cancelWebhookIntake: options.cancelWebhookIntake,
          beforeAcknowledgement: options.beforeAcknowledgement,
          progressReporter: options.progressReporter,
          sessionBusy: (sessionId) => sessionHasItemInFlight(options.store, sessionId),
          signal,
          ledger,
          pollMs: intakePollMs(options.store),
        });
  const consume = options.consume ?? true;
  const onEvent = consume ? intake?.onEvent : undefined;
  let running: Promise<LinearRunning> | null = null;
  return {
    hootIssues:
      client === null ? null : createHootIssueTracker(defaultCallerClient(client, "hoot")),
    findingIssues:
      client === null
        ? null
        : createFindingIssueAdapter(defaultCallerClient(client, "finding-groups")),
    improvementIssues:
      client === null
        ? null
        : createLinearImprovementIssueLookup(defaultCallerClient(client, "finding-groups")),
    issueDelegation:
      client === null ? null : createLinearIssueDelegation(callerClient(client, "auth")),
    improvementDelivery:
      client === null
        ? null
        : createLinearImprovementDelivery(defaultCallerClient(client, "finding-groups")),
    memberships: client === null ? null : createLinearMembershipReads(callerClient(client, "auth")),
    webhook: consume ? { store, onEvent, intake: intake?.queue } : { store },
    tracker,
    startSession:
      client === null || intake === undefined
        ? null
        : createSessionStarter({
            client: defaultCallerClient(client, "session-start"),
            store,
            appUserId: settings.appUserId,
            ...(onEvent ? { onEvent } : {}),
          }),
    files,
    access:
      client === null
        ? null
        : createLinearAccessReads(
            callerClient(client, "task-access"),
            options.client ? async () => (await options.client!()).clientId : settings.clientId,
          ),
    issueLifecycle: client === null ? null : createLinearIssueLifecycle(client, starts),
    usage: async () => ({
      ...ledger.usage(),
      lastCatchUpMs: await store.getCursor(CATCH_UP_CURSOR),
    }),
    start() {
      running ??= consume ? startRunning() : Promise.resolve(recordOnly());
      return running;
    },
  };

  async function startRunning(): Promise<LinearRunning> {
    let poller: CatchUpPoller | null = null;
    let starting: Promise<CatchUpPoller | null> | null = null;
    let unlisten = async () => {};
    const current = () =>
      (starting ??= (async () => {
        if (poller !== null || signal.aborted) return poller;
        const allowed = await accessAllowed().catch((error: unknown) => {
          journalCaught(error, "runtime.startRunning.accessAllowed", null);
          return false;
        });
        if (!allowed) return null;
        poller = await startPoller({
          auth,
          onEvent,
          intake: intake?.queue,
          store,
          fetchImpl: options.fetch,
          ledger,
          db: options.store,
          teamId: settings.teamId,
          appUserId: settings.appUserId,
          submitCommand:
            options.submitCommand ??
            (async (command) => await persistStopCommand(options.store, command)),
        });
        if (poller !== null) {
          const found = poller;
          const replay = () =>
            void found.replayUnhandled().catch((error: unknown) => {
              journalCaught(error, "runtime.startRunning.replayUnhandled", null);
            });
          const listening =
            intake === undefined
              ? listenForNotify(options.store, "paws_inbox_ready", replay, "linear.replay", replay)
              : wakeIntakeOnInsert(options.store, intake.queue, replay);
          const backstop = setInterval(replay, intakePollMs(options.store));
          backstop.unref?.();
          unlisten = async () => {
            clearInterval(backstop);
            await listening();
          };
          intake?.queue.wake();
          replay();
        }
        return poller;
      })().finally(() => {
        starting = null;
      }));
    await current();
    return {
      async catchUp() {
        await (await current())?.pollNow().catch((error: unknown) => {
          journalCaught(error, "runtime.startRunning.catchUp", null);
        });
        intake?.queue.wake();
        await intake?.queue.idle();
      },
      async pollDue() {
        await (await current())?.pollDue();
      },
      async stop() {
        stopping.abort();
        await starting;
        const polling = poller?.stop();
        const queued = intake?.queue.stop();
        await Promise.all([polling, queued, onEvent?.close(), unlisten()]);
      },
    };
  }
}

async function startPoller(options: {
  auth: LinearAuth;
  onEvent: ((event: AcceptedLinearEvent) => Promise<void | boolean>) | undefined;
  intake: IntakeQueue | undefined;
  store: ReturnType<typeof createInboxStore>;
  fetchImpl: FetchLike | undefined;
  ledger: LinearLedger;
  db: Db;
  teamId: string | null;
  appUserId: string | null;
  submitCommand: (command: LinearCommand) => Promise<void>;
}): Promise<CatchUpPoller | null> {
  if (!(await options.auth.hasToken()) || options.onEvent === undefined) return null;
  const client = createLinearClient({
    auth: options.auth,
    fetch: options.fetchImpl,
    ledger: options.ledger,
  });
  return startCatchUpPoller({
    source: createIntakePollSource(callerClient(client, "poller"), {
      teamId: options.teamId,
      appUserId: options.appUserId,
    }),
    store: options.store,
    onEvent: options.onEvent,
    intake: options.intake,
    db: options.db,
    submitCommand: options.submitCommand,
    timer: false,
  });
}

function recordOnly(): LinearRunning {
  return {
    catchUp: async () => undefined,
    pollDue: async () => undefined,
    stop: async () => undefined,
  };
}

/** The session already has an item running, verifying, waiting for an answer or merging. */
export function sessionHasItemInFlight(db: Db, sessionId: string): Promise<boolean> {
  return sessionHasItemInStates(db, sessionId, IN_FLIGHT_ITEM_STATES);
}
