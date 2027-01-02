import { randomUUID } from "node:crypto";
import {
  lockWorkItemStateSteps,
  nameWorkIssueSteps,
  openSourceIssueWorkSteps,
  renewWorkIssueSteps,
  workIssueSteps,
  workStartSteps,
  type Db,
  type WorkIssueRow,
} from "../db";
import { journalCaught } from "../journal";
import type { IssueProvider, IssueProviderBrief } from "../plugins";
import type { NewIssuePlaces } from "./places";
import type { NewIssueReader } from "./work";

const ANSWERED = "Paws isn't looking for an issue of this work any more. Reload the page.";

export type LostIssueAnswer = (work: {
  itemId: string;
  /* Invariant: The key or the address of the issue. Null says that the tracker made none, and a new one is wanted. */
  issue: string | null;
}) => Promise<string | null>;

type Connection = Readonly<{
  source: string;
  label: string;
  instance: string;
  provider: IssueProvider;
  place: string | null;
}>;

/* Invariant: Gives what stands in the way, or null. The caller checks who asks, and starts the work again. */
export function lostIssueAnswer(options: {
  store: Db;
  places: Pick<NewIssuePlaces, "find">;
  provider: (instance: string) => IssueProvider | undefined;
  read: NewIssueReader;
  now?: () => number;
}): LostIssueAnswer {
  const { store } = options;
  const now = options.now ?? Date.now;

  /* Why: A tracker that was connected again has another connection, and the issue is still there. */
  async function connectionOf(row: WorkIssueRow): Promise<Connection | null> {
    const { provider: source, label, instance, place } = row;
    const provider = options.provider(instance!);
    if (provider)
      return { source: source!, label: label ?? source!, instance: instance!, provider, place };
    const start = await store.run((q) => workStartSteps(q, row.itemId));
    const found = await options.places.find(row.workspaceId, start?.repository ?? null);
    return found.kind === "place" ? { ...found, place: found.place.id } : null;
  }

  return async ({ itemId, issue }) => {
    const row = await store.run((q) => workIssueSteps(q, itemId));
    if (row?.state !== "uncertain" || !row.instance || !row.provider) return ANSWERED;
    if (issue === null)
      return store.transaction(function* (q) {
        yield* lockWorkItemStateSteps(q, itemId);
        return (yield* renewWorkIssueSteps(q, itemId, randomUUID(), now())) ? null : ANSWERED;
      });
    const text = issue.trim();
    let label = row.label ?? row.provider;
    const unread = () => `${label} doesn't answer right now. Try again in a moment.`;
    let at: Connection | null = null;
    try {
      at = await connectionOf(row);
    } catch (error) {
      journalCaught(error, "lostIssue.connection", itemId);
    }
    if (!at) return unread();
    const { source, instance, provider, place } = at;
    label = at.label;
    const named = provider.named ? provider.named(text) : text;
    let brief: IssueProviderBrief | null = null;
    try {
      if (named) brief = await provider.load(named);
      if (brief === null) return `${label} has no open issue ${text} that Paws can read.`;
      const { externalId, key } = brief;
      if (brief.team && brief.team.id !== place)
        return `${key} is not in the place where Paws makes new issues.`;
      const url = brief.url ?? null;
      const made = { provider: source, externalId, key, ...(url ? { url } : {}) };
      const found = await options.read({ instance, issue: made });
      if (found.kind === "refused") return found.reason;
      if (found.kind !== "ready") return unread();
      return await store.transaction(function* (q) {
        yield* lockWorkItemStateSteps(q, itemId);
        if ((yield* openSourceIssueWorkSteps(q, { instance, externalId })).length)
          return `Other work in Paws already has the issue ${key}.`;
        const known = { provider: source, label, instance };
        const change = { ...known, issueExternalId: externalId, issueKey: key, issueUrl: url };
        return (yield* nameWorkIssueSteps(q, itemId, change, now())) ? null : ANSWERED;
      });
    } catch (error) {
      journalCaught(error, "lostIssue.read", itemId);
      return unread();
    }
  };
}
