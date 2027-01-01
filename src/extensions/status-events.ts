import { storable } from "../core";
import {
  currentStatusMarksSteps,
  DEFAULT_OUTBOX_MAX_ATTEMPTS,
  isCurrentWorkSteps,
  isOutboxCurrentSteps,
  lookAtStatusesSteps,
  nextStatusSteps,
  OutboxFinalDisposition,
  OutboxWait,
  saveExtensionFailureSteps,
  statusAnswerSteps,
  statusWorkSteps,
  waitForStatusEventSteps,
  type Db,
  type OutboxDeliveryContext,
  type OutboxRow,
  type OutsideStatuses,
  type StatusAsk,
  type StatusPlace,
  type WaitingStatus,
} from "../db";
import { journal, journalCaught } from "../journal";
import type { InstalledExtension } from "../plugin-packages";
import { pluginIdOf } from "../plugin-settings";
import { settingNames, type PluginDefinition, type SessionMirrorStatus } from "../plugins";
import type { RepositoryConfig } from "../repository-config";
import { ended, type EventCall } from "./event-call";
import type { NotReady, OwnExtensions, Ready, Values } from "./own";
import { choosesPlugin } from "./own-events";

const RETRY_MS = 10 * 60_000;
/* Why: The file only says here whether a status is worth a row. It is read again before one goes out. */
const FILE_MS = 5 * 60_000;

export type StatusEvents = Readonly<{
  statuses: OutsideStatuses<SessionMirrorStatus>;
  read: (repository: string) => Promise<RepositoryConfig>;
  /* Invariant: The address of the work's page in Paws, when Paws has an address. */
  link: (itemId: string) => string | null;
  now?: () => number;
}>;

/* Security: A switch is on only when the plugin declares it and an admin saved it. A default of the plugin turns nothing on. */
export function sharesOf(definition: PluginDefinition, saved: Values) {
  const declared = settingNames(definition.settings);
  const on = (name: string) => declared.includes(name) && saved[name] === true;
  return {
    workflowWords: on("share_workflow_words"),
    issueKeys: on("share_issue_keys"),
    issueTitles: on("share_issue_titles"),
  };
}

const listens = ({ extension }: InstalledExtension) => !!extension.on?.["status.changed"];

/* Invariant: Each plugin that listens is a place of its own for the status of work. */
export function createStatusEvents(
  store: Db,
  own: OwnExtensions,
  calls: EventCall,
  { statuses, read, link, now = Date.now }: StatusEvents,
) {
  const files = new Map<string, { at: number; file: RepositoryConfig }>();
  async function readFile(repository: string) {
    const file = await read(repository);
    /* Why: A file that couldn't be read is tried again at the next look. */
    if (file.mainCommit) files.set(repository, { at: now(), file });
    return file;
  }
  async function knownFile(repository: string): Promise<[string, RepositoryConfig][]> {
    const known = files.get(repository);
    if (known && known.at > now() - FILE_MS) return [[repository, known.file]];
    return readFile(repository).then(
      (file) => [[repository, file]],
      () => [],
    );
  }

  function placeOf(
    installed: InstalledExtension,
    chosenIn: ReadonlyMap<string, RepositoryConfig>,
  ): StatusPlace {
    const { definition } = installed.extension;
    return {
      id: pluginIdOf(definition),
      *asks(q, itemIds) {
        const states = new Map<string, Ready | NotReady>();
        const asks = new Map<string, StatusAsk>();
        for (const work of yield* statusWorkSteps(q, itemIds)) {
          const { workspaceId } = work;
          const file = chosenIn.get(work.repository);
          const state =
            states.get(workspaceId) ?? (yield* own.readySteps(q, workspaceId, installed));
          states.set(workspaceId, state);
          if (!file || typeof state === "string") continue;
          if (!choosesPlugin(file, definition.name, state.values)) continue;
          const shares = sharesOf(definition, state.saved);
          const issue = {
            key: shares.issueKeys ? work.key : null,
            title: shares.issueTitles ? work.title : null,
          };
          asks.set(work.itemId, { shares, issue });
        }
        return asks;
      },
      *wait(q, itemId, at, time) {
        const [work] = yield* statusWorkSteps(q, [itemId]);
        if (!work) return;
        const to = { package: installed.package, plugin: definition.name, itemId };
        yield* waitForStatusEventSteps(q, { ...to, workspaceId: work.workspaceId }, at, time);
      },
    };
  }

  async function places(): Promise<StatusPlace[]> {
    const listening = own.list().filter(listens);
    if (listening.length === 0) return [];
    const work = await store.run(function* (q) {
      const marks = yield* currentStatusMarksSteps(q, now());
      return yield* statusWorkSteps(
        q,
        marks.map(({ itemId }) => itemId),
      );
    });
    const repositories = [...new Set(work.map(({ repository }) => repository))];
    const known = new Map((await Promise.all(repositories.map(knownFile))).flat());
    return listening.map((one) => placeOf(one, known));
  }

  async function send(row: OutboxRow, { signal }: OutboxDeliveryContext) {
    const sent = row.payload as WaitingStatus;
    const { itemId, workspaceId } = sent;
    if (
      row.attempts - (row.maxAttempts - DEFAULT_OUTBOX_MAX_ATTEMPTS) >
      DEFAULT_OUTBOX_MAX_ATTEMPTS
    )
      throw ended("Paws stopped during every try of this status.");
    const installed = own
      .list()
      .find((one) => one.package === sent.package && one.extension.definition.name === sent.plugin);
    const listener = installed?.extension.on?.["status.changed"];
    const [work] = await store.run((q) => statusWorkSteps(q, [itemId]));
    /* Why: The next look leaves a new row once the plugin runs again. */
    if (!installed || !listener || !work) throw ended("The plugin takes no status now.");
    const { repository } = work;
    const ready = await own.ready(workspaceId, installed);
    if (typeof ready === "string") throw ended("The plugin takes no status now.");
    const file = await readFile(repository).catch(() => null);
    if (!file) throw ended("The repository's file can't be read now.");
    const place = placeOf(installed, new Map([[repository, file]]));
    const release = calls.take(sent.package);
    try {
      const found = await store.transaction((q) =>
        nextStatusSteps(q, itemId, place, statuses, now()),
      );
      if (!found.next) throw ended("The plugin has the newest status.");
      const { status, number, ask } = found.next;
      const meta = { id: `status:${itemId}:${number}`, at: now(), attempt: 1 };
      const event = {
        ...{ sequence: number, repository, itemId, link: link(itemId), status },
        issue: ask.issue ?? { key: null, title: null },
      };
      const problem = await calls.call(
        row,
        signal,
        { installed, workspaceId, values: ready.values, place: { repository, itemId } },
        (paws) => listener(paws, event, meta),
      );
      const open = await store.transaction(function* (q) {
        if (!(yield* isOutboxCurrentSteps(q, row))) return true;
        if (problem)
          yield* saveExtensionFailureSteps(q, sent, {
            ...{ event: row.op, at: now(), attempt: 1, again: problem.again },
            reason: storable(problem.reason, 500),
          });
        if (problem?.again) return yield* isCurrentWorkSteps(q, itemId, now());
        yield* statusAnswerSteps(q, found.before, "sent", now());
        /* Why: The work can have changed during the send, and the last status may have to go out once more. */
        yield* lookAtStatusesSteps(q, [itemId], [place], statuses, now());
        return false;
      });
      // Security: The log and the outbox say only that it failed, as with every event.
      const result = !problem ? "done" : problem.again ? "failed" : "given_up";
      journal(
        `extension_event plugin=${sent.plugin} event=${row.op} id=${meta.id} result=${result}`,
      );
      if (open) throw new OutboxWait("The plugin failed.", RETRY_MS);
      if (problem) throw ended("The plugin gave up on this status.");
    } finally {
      release();
    }
  }
  /* Invariant: Nothing but the plugin gives a status up, so a row that failed in Paws itself waits too. */
  const deliver = (row: OutboxRow, context: OutboxDeliveryContext) =>
    send(row, context).catch((error: unknown) => {
      if (error instanceof OutboxWait || error instanceof OutboxFinalDisposition) throw error;
      journalCaught(error, "extensions.status", null);
      throw new OutboxWait("The status couldn't be sent.", RETRY_MS);
    });
  return { places, deliver };
}
