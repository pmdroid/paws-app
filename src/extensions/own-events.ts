import { createHash } from "node:crypto";
import { storable } from "../core";
import {
  DEFAULT_OUTBOX_MAX_ATTEMPTS,
  enqueueOutboxOnceSteps,
  isOutboxCurrentSteps,
  OutboxRetry,
  OutboxWait,
  saveExtensionFailureSteps,
  type Db,
  type OutboxHandler,
  type OutboxRow,
  type Q,
} from "../db";
import { journal } from "../journal";
import { storedExtensionsSteps } from "../plugin-packages";
import type {
  CodeHost,
  CodeHostEvent,
  ExtensionEventName,
  ExtensionEvents,
  Handled,
  HostCheck,
  JsonValue,
  Paws,
} from "../plugins";
import type { RepositoryConfig } from "../repository-config";
import { ended, type EventCall } from "./event-call";
import { extensionSettingsSteps, type OwnExtensions } from "./own";

/* Why: An event that waited long can wait a little longer, so a plugin that stays off costs little. */
const waitFor = (age: number) => Math.min(Math.max(Math.ceil(age / 10), 60_000), 15 * 60_000);
const LONGEST_WAIT_MS = 7 * 24 * 60 * 60_000;
const PAUSES_MS = [30_000, 120_000, 600_000, 3_600_000];
const HOST_MS = 20_000;

/* Why: A status is made right before it goes out, so its row holds no data. */
type Told = Exclude<ExtensionEventName, "status.changed">;
export type OwnEvent<N extends Told = Told> = {
  [K in N]: Readonly<{ name: K; id: string; at: number; data: ExtensionEvents[K] }>;
}[N];
type Sent = {
  id: string;
  at: number;
  workspaceId: string;
  package: string;
  plugin: string;
  settingsRevision: number;
  /* Why: What the repository's file said about the plugin's event, at the commit of the event. */
  override?: Override;
  data: ExtensionEvents[Told];
};
type Override = NonNullable<NonNullable<RepositoryConfig["events"]>[string]>;
type Listener = (
  paws: Paws,
  data: Sent["data"],
  meta: { id: string; at: number; attempt: number },
) => Promise<Handled>;

/* Invariant: A repository that lists its plugins gets those alone. Without a list, an admin's default counts. */
export const choosesPlugin = (
  file: RepositoryConfig,
  name: string,
  values: Readonly<Record<string, JsonValue>>,
) =>
  !file.error &&
  !!file.mainCommit &&
  (file.plugins?.includes(name) ?? values.default_for_repositories === true);

/* Invariant: Null when the event is no longer about the newest commit of the default branch, or the code host can't say. */
export async function branchFacts(
  { repository, commit }: CodeHostEvent & { kind: "checks" },
  host: CodeHost,
  read: (name: string) => Promise<RepositoryConfig>,
) {
  const call = { signal: AbortSignal.timeout(HOST_MS) };
  const head = await host.files.resolve(repository, null, call);
  if (head.state !== "ready" || head.value.commit !== commit) return null;
  const [checks, repos, file] = await Promise.all([
    host.checks(repository, commit, call),
    host.repositories(call),
    read(repository),
  ]);
  if (!checks.known || repos.state !== "ready") return null;
  const repo = repos.value.find((r) => r.id === repository);
  return repo ? { branch: repo.defaultBranch, head: commit, checks: checks.value, file } : null;
}

/* Security: A repository can narrow what the workspace allows, but it can't widen it or turn on automatic starts. Null when it asks only for checks that the workspace doesn't allow. */
export function narrowed(
  values: Readonly<Record<string, JsonValue>>,
  override: Override | undefined,
): Readonly<Record<string, JsonValue>> | null {
  if (!override) return values;
  const allowed = Array.isArray(values.checks) ? values.checks : [];
  const asked = override.checks ?? [];
  const checks = !asked.length
    ? allowed
    : allowed.length
      ? asked.filter((name) => allowed.includes(name))
      : asked;
  if (asked.length && !checks.length) return null;
  return { ...values, checks, ...(override.start === "propose" ? { start: "propose" } : {}) };
}

export function branchEvent(
  repository: string,
  { branch, head, checks }: { branch: string; head: string; checks: readonly HostCheck[] },
): OwnEvent<"branch.checked"> {
  const states = checks.map((check) => JSON.stringify(check)).sort();
  return {
    name: "branch.checked",
    // Invariant: The same state of the same commit is one event, however often the code host sends it.
    id: createHash("sha256")
      .update(JSON.stringify([repository, branch, head, states]))
      .digest("hex"),
    at: Date.now(),
    data: {
      repository,
      branch,
      head,
      checks: checks.map(({ name, state, cancelled, url, completedAt }) => ({
        ...{ name, state, url, completedAt },
        ...(cancelled ? { cancelled } : {}),
      })),
    },
  };
}

export function createOwnEvents(store: Db, own: OwnExtensions, calls: EventCall) {
  function* receiversSteps(q: Q, workspaceId: string, name: Told) {
    const found = [];
    // Why: A plugin that is stopped or being updated gets the event later, so the stored packages count and not the running ones.
    for (const extension of yield* storedExtensionsSteps(q)) {
      if (!extension.events.includes(name)) continue;
      const state = yield* extensionSettingsSteps(q, workspaceId, extension.definition);
      if (state) found.push({ ...extension, ...state });
    }
    return found;
  }

  const wanted = (workspaceId: string, name: Told) =>
    store.run(function* (q) {
      return (yield* receiversSteps(q, workspaceId, name)).length > 0;
    });

  /* Invariant: Called in the transaction that saves the reported change, so both are saved or neither. */
  function* sendSteps(q: Q, workspaceId: string, file: RepositoryConfig, event: OwnEvent) {
    const { name, id, at, data } = event;
    for (const to of yield* receiversSteps(q, workspaceId, name)) {
      const plugin = to.definition.name;
      // Why: A default branch that fails is reported for every repository of the workspace, also for one that lists other plugins for its agents.
      const reports = name === "branch.checked" && to.definition.needs.includes("signals");
      if (!reports && !choosesPlugin(file, plugin, to.values)) continue;
      const { repositoryEvent } = to.definition;
      const override =
        repositoryEvent && "branch" in data && file.mainCommit === data.head
          ? file.events?.[repositoryEvent]
          : undefined;
      const payload: Sent = {
        ...{ id, at, workspaceId, plugin, data },
        package: to.package,
        settingsRevision: to.revision,
        ...(override ? { override } : {}),
      };
      yield* enqueueOutboxOnceSteps(q, {
        target: "extension",
        op: name,
        idempotencyKey: `extension:${id}:${workspaceId}:${to.package}`,
        payload,
        // Why: What people wait for goes first.
        priority: 9,
      });
    }
  }

  const stateSteps = function* (q: Q, sent: Sent) {
    const stored = (yield* storedExtensionsSteps(q)).find(
      (entry) => entry.package === sent.package && entry.definition.name === sent.plugin,
    );
    if (!stored) return "The plugin was removed.";
    const state = yield* extensionSettingsSteps(q, sent.workspaceId, stored.definition);
    return state ? { build: stored.build, revision: state.revision } : "The plugin was turned off.";
  };
  const fail = (
    q: Q,
    sent: Sent,
    row: OutboxRow,
    attempt: number,
    reason: string,
    again: boolean,
  ) =>
    saveExtensionFailureSteps(q, sent, {
      ...{ event: row.op, at: Date.now(), attempt, again },
      reason: storable(reason, 500),
    });

  const deliver: OutboxHandler = async (row, { signal }) => {
    const sent = row.payload as Sent;
    const { id, at, workspaceId, data } = sent;
    // Invariant: Every wait raises both numbers, so only a real try counts here. A crash during a try counts too.
    const attempt = row.attempts - (row.maxAttempts - DEFAULT_OUTBOX_MAX_ATTEMPTS);
    const before = await store.run((q) => stateSteps(q, sent));
    if (typeof before === "string") throw ended(before);
    const installed = own
      .list()
      .find((entry) => entry.package === sent.package && entry.build === before.build);
    const ready = installed && (await own.ready(workspaceId, installed));
    if (!installed || typeof ready !== "object") {
      const age = Date.now() - row.createdAt;
      if (age < LONGEST_WAIT_MS) throw new OutboxWait("The plugin isn't ready yet.", waitFor(age));
      const reason = "The plugin didn't run or had no settings for a week.";
      await store.transaction((q) => fail(q, sent, row, 0, reason, false));
      throw ended(reason);
    }
    if (attempt > DEFAULT_OUTBOX_MAX_ATTEMPTS)
      throw ended("Paws stopped during every try of this event.");
    const listener = (installed.extension.on as Record<string, Listener> | undefined)?.[row.op];
    if (!listener) throw ended("The plugin no longer takes this event.");
    const values = narrowed(ready.values, sent.override);
    if (!values) throw ended("The repository names only checks that the workspace doesn't allow.");
    const release = calls.take(sent.package);
    const started = Date.now();
    const place = {
      repository: data.repository,
      ...("itemId" in data ? { itemId: data.itemId } : {}),
    };
    const problem = await calls
      .call(row, signal, { installed, workspaceId, values, place }, (paws) =>
        listener(paws, data, { id, at, attempt }),
      )
      .finally(release);
    if (attempt >= DEFAULT_OUTBOX_MAX_ATTEMPTS && problem) problem.again = false;
    const changed = await store.transaction(function* (q) {
      if (!(yield* isOutboxCurrentSteps(q, row))) return "lost";
      const now = yield* stateSteps(q, sent);
      if (typeof now === "string") return now;
      if (now.build !== before.build || now.revision !== ready.revision) return "changed";
      if (problem) yield* fail(q, sent, row, attempt, problem.reason, problem.again);
      return null;
    });
    // Security: The log and the outbox say only that it failed. The plugin's own words can quote a finding.
    const result = changed
      ? "discarded"
      : !problem
        ? "done"
        : problem.again
          ? "failed"
          : "given_up";
    journal(
      `extension_event plugin=${sent.plugin} event=${row.op} id=${id} attempt=${attempt} ms=${Date.now() - started} result=${result}`,
    );
    if (changed === "lost" || changed === "changed")
      throw new OutboxWait("The plugin changed during the delivery.", 0);
    if (changed) throw ended(changed);
    if (problem?.again) throw new OutboxRetry("The plugin failed.", PAUSES_MS[attempt - 1]!);
    if (problem) throw ended("The plugin gave up on this event.");
  };
  return { wanted, sendSteps, deliver };
}
