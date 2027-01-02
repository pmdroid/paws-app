import { untilAborted } from "../core";
import { connectedRepositoryTeamIdsSteps, type Db } from "../db";
import type { IssueIntake } from "../issue-intake";
import type { IssueSources } from "../issue-sources";
import { journalCaught } from "../journal";
import type { IssueProvider } from "../plugins";
import { choiceSteps, type RunningTrackers } from "./choice";

const LIST_MS = 15_000;
const FACT_MS = 3_000;
const PAGES = 100;
/* Why: The repository that the work is in. An admin chooses the tracker, never one of its repositories. */
export const OWN_REPOSITORY = { id: "repository", name: "The repository of the work" };

type Place = { id: string; name: string };
type Tracker = {
  source: string;
  label: string;
  instance: string;
  provider: IssueProvider;
  places: readonly Place[];
};
/* Invariant: `instance` is the connected tracker that creates the issue in `place`. */
export type NewIssuePlace =
  | {
      kind: "place";
      source: string;
      label: string;
      instance: string;
      provider: IssueProvider;
      place: Place;
    }
  | { kind: "none" }
  | { kind: "choose"; reason: string };

export type NewIssuePlaces = ReturnType<typeof createNewIssuePlaces>;

export function createNewIssuePlaces(options: {
  store: Db;
  sources: readonly { definition: { name: string }; label: string }[];
  active: IssueSources["activeFor"];
  /* Why: A tracker whose issues live with the code, such as GitHub Issues. */
  repositoryTracker: { definition: { name: string }; label: string } | undefined;
  repositorySources: IssueIntake["repositorySources"];
}) {
  const { store, active, repositoryTracker } = options;
  const byRepository = repositoryTracker?.definition.name ?? null;
  const labels = new Map(
    [...options.sources, ...(repositoryTracker ? [repositoryTracker] : [])].map(
      ({ definition, label }) => [definition.name, label],
    ),
  );
  const running: RunningTrackers = {
    sources: new Set(options.sources.map(({ definition }) => definition.name)),
    byRepository,
  };
  const read = (workspaceId: string) => store.run((q) => choiceSteps(q, workspaceId, running));

  async function listPlaces(label: string, provider: IssueProvider, signal: AbortSignal) {
    const found: Place[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < PAGES; page++) {
      const from: string | null = cursor;
      const listed: Awaited<ReturnType<NonNullable<IssueProvider["places"]>>> = await untilAborted(
        signal,
        () => provider.places!(from, { signal }),
      );
      found.push(...listed.items);
      if (listed.next === null) return found;
      cursor = listed.next;
    }
    throw new Error(`${label} has too many places for new issues.`);
  }

  /* Invariant: Null for a tracker that can't create issues. A connected one that doesn't work right now throws, so that nothing goes on without an issue only because of that. */
  async function connectedTracker(
    workspaceId: string,
    source: string,
    connectedAs: string,
    signal: AbortSignal,
  ): Promise<Tracker | null> {
    const label = labels.get(source)!;
    const served = active(workspaceId, source);
    if (!served) throw new Error(`Paws can't use the connection to ${label} right now.`);
    const { install, provider } = served;
    if (!provider.create || !provider.places) return null;
    const connection = await provider.connection();
    if (!connection.connected) throw new Error(connection.reason);
    const places = await listPlaces(label, provider, signal);
    // Security: The places of an earlier connection must not count for the one that replaced it.
    if (
      active(workspaceId, source) !== served ||
      (await read(workspaceId)).connections.get(source) !== connectedAs
    )
      throw new Error(`The connection to ${label} changed.`);
    return { source, label, instance: install.instance, provider, places };
  }

  async function repositoryTrackerOf(
    workspaceId: string,
    repository: string,
    signal: AbortSignal,
  ): Promise<Tracker | null> {
    const own = options
      .repositorySources(workspaceId)
      .find((entry) => entry.repository.toLowerCase() === repository.toLowerCase());
    if (!repositoryTracker || !own?.provider.create || !own.provider.places) return null;
    const { definition, label } = repositoryTracker;
    const { instance, provider } = own;
    if (!(await provider.connection()).connected) return null;
    if (!(await own.active())) throw new Error(`Paws can't use ${label} there right now.`);
    const places = await listPlaces(label, provider, signal);
    return { source: definition.name, label, instance, provider, places };
  }

  const where = (label: string) => `Workspace › Plugins › ${label}`;

  /* Invariant: Where the issue of a new piece of work goes. It asks the trackers, so never call it inside a transaction. It throws when a tracker that counts doesn't answer, and then nobody knows the place yet. */
  async function find(
    workspaceId: string,
    repository: string | null,
    signal: AbortSignal = AbortSignal.timeout(LIST_MS),
  ): Promise<NewIssuePlace> {
    const { choice, connections, teams } = await store.run(function* (q) {
      return {
        ...(yield* choiceSteps(q, workspaceId, running)),
        teams: repository ? yield* connectedRepositoryTeamIdsSteps(q, workspaceId, repository) : [],
      };
    });
    const asked = choice ? [choice.source] : [...connections.keys()];
    const trackers = (
      await Promise.all(
        asked.map((source) =>
          source === byRepository
            ? repository && repositoryTrackerOf(workspaceId, repository, signal)
            : connectedTracker(workspaceId, source, connections.get(source)!, signal),
        ),
      )
    ).filter((tracker) => !!tracker);
    const at = ({ places: _places, ...tracker }: Tracker, place: Place): NewIssuePlace => ({
      kind: "place",
      ...tracker,
      place,
    });

    const [only] = trackers;
    if (only && trackers.length === 1) {
      const own = only.places.filter(({ id }) => teams.includes(id));
      if (own.length === 1) return at(only, own[0]!);
    }
    if (choice) {
      if (!only) return { kind: "none" };
      const place =
        choice.source === byRepository
          ? only.places[0]
          : only.places.find(({ id }) => id === choice.id);
      if (place) return at(only, place);
      return {
        kind: "choose",
        reason: `${choice.name} is gone in ${only.label}, or Paws may not use it any more. An admin has to choose another place for new issues in ${where(only.label)}.`,
      };
    }
    const all = trackers.flatMap((tracker) => tracker.places.map((place) => ({ tracker, place })));
    if (!all[0]) return { kind: "none" };
    if (all.length === 1) return at(all[0].tracker, all[0].place);
    const pages = [...new Set(all.map(({ tracker }) => where(tracker.label)))];
    return {
      kind: "choose",
      reason: `New issues can go to several places. An admin has to choose one in ${pages.join(" or ")}.`,
    };
  }

  /* Why: The page of a tracker says what stops new work. It can't wait long for a tracker, and then it says nothing. */
  async function facts(workspaceId: string) {
    const signal = AbortSignal.timeout(FACT_MS);
    try {
      const [first] = options.repositorySources(workspaceId);
      for (const repository of first ? [null, first.repository] : [null]) {
        const found = await untilAborted(signal, () => find(workspaceId, repository, signal));
        if (found.kind === "choose") return [{ name: "Place for new issues", text: found.reason }];
      }
    } catch (error) {
      journalCaught(error, "newIssuePlaces.facts", null);
    }
    return [];
  }

  /* Invariant: What an admin can choose on this tracker's page, or null while the tracker isn't connected or can't create issues. */
  async function offered(workspaceId: string, source: string, signal: AbortSignal) {
    const { revision, choice, connections } = await read(workspaceId);
    const connection = connections.get(source);
    if (connection === undefined) return null;
    const tracker =
      source !== byRepository
        ? await connectedTracker(workspaceId, source, connection, signal)
        : options.repositorySources(workspaceId).length
          ? { label: repositoryTracker!.label, places: [OWN_REPOSITORY] }
          : null;
    if (!tracker) return null;
    const { label, places } = tracker;
    const here = choice?.source === source;
    return {
      ...{ source, label, connection, revision, places },
      chosen: here ? { id: choice.id, name: choice.name } : null,
      elsewhere: choice && !here ? labels.get(choice.source)! : null,
    };
  }

  return { find, facts, offered, running };
}
