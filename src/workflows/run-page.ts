import { hostAddress } from "../core";
import type {
  WorkflowAsk,
  WorkflowMachineAsk,
  WorkflowRunLine,
  WorkflowRunPage,
  WorkflowRunStep,
} from "../dashboard";
import {
  executionsSteps,
  nextWorkflowRunSteps,
  trackerHostsSteps,
  visibleWorkSteps,
  workflowFilesSteps,
  workflowRunHeadsSteps,
  workflowRunSteps,
  workflowSourceSteps,
  workflowTeamsSteps,
  workspaceMemberNamesSteps,
  workStartForKeySteps,
  type Db,
  type Execution,
  type Q,
  type Steps,
  type WorkflowRunLine as StoredLine,
} from "../db";
import type { OwnExtensions } from "../extensions";
import { Evidence, type Contract, type Step, type Thing } from "../plugins";
import { LOOK_MINUTES } from "../runner-protocol";
import { personRefusalSteps, seesRunSteps } from "./access";
import { after, before, ways, type Definition, type Kit } from "./definition";
import { BLOCK, MOST_TEXT, SHIPPED } from "../issue-flows";
import { PLACE } from "./reading";
import { callOf, DECISION, mayWrite, type Run, type With } from "./runner";
import { changesOf, formOf, shownOf, workIn, type Sight } from "./shown";
import { workKeyOf } from "./work";

/* Security: `keys` are the sessions through which this person may see work, as on every other page. */
export type Viewer = Readonly<{ workspaceId: string; userId: string; keys: readonly string[] }>;
export type PeopleOptions = Readonly<{
  store: Db;
  own: Pick<OwnExtensions, "list">;
  contextOf(workspaceId: string): Promise<With>;
}>;
export const lineOf = (line: StoredLine, mayPress: boolean): WorkflowRunLine => ({
  ...{ id: line.id, team: line.team, workflow: line.workflow },
  ...{ workflowTitle: line.workflowTitle, title: line.title },
  ...{ state: line.now, since: line.createdAt, waitsForMe: line.waits && mayPress },
});

export const contractOf = (kit: Kit, run: Run, id: string): Contract | undefined => {
  if (id === "trigger") return kit.triggers.get(run.trigger)?.gives;
  const own = run.definition.steps[id];
  if (own?.use === DECISION) return contractOf(kit, run, own.takes.show as string);
  return kit.steps.get(own?.use ?? "")?.gives;
};

/* Why: The database sorts the steps by name, so what each one waits for says their order. */
function inOrder({ steps }: Definition): string[] {
  const known = new Map<string, number>();
  const depth = (id: string): number => {
    const at =
      known.get(id) ??
      Math.max(0, ...before(steps[id]!).map((one) => (one === "trigger" ? 1 : depth(one) + 1)));
    known.set(id, at);
    return at;
  };
  return Object.keys(steps)
    .map((id) => ({ id, at: depth(id) }))
    .toSorted((a, b) => a.at - b.at)
    .map(({ id }) => id);
}

const GOES_ON_WITH = new Set<string>(["paws/start-work", ...BLOCK]);
/* Why: The database sorts the choices too. The one that work goes on with comes first, and one that ends the run comes last. */
function buttonsOf({ definition: { steps } }: Run, id: string): WorkflowAsk["buttons"] {
  const { choices = {} } = steps[id]!.with as { choices?: Readonly<Record<string, string>> };
  const rank = (choice: string) => {
    const next = Object.values(steps).filter(({ when }) =>
      ways(when).some((way) => way.step === id && way.choice === choice),
    );
    return next.some(({ use }) => GOES_ON_WITH.has(use)) ? 0 : next.length ? 1 : 2;
  };
  return Object.entries(choices)
    .map(([choice, label]) => ({ choice, label }))
    .toSorted((a, b) => rank(a.choice) - rank(b.choice));
}

/* Security: A person may send work only where the file or its team allows it. An issue may also stay where it is. */
export function* repositoriesSteps(q: Q, run: Run): Steps<readonly string[]> {
  let { repositories } = run.definition;
  if (!repositories.length && run.team !== null)
    repositories =
      (yield* workflowTeamsSteps(q, run.workspaceId)).find(({ name }) => name === run.team)
        ?.repositories ?? [];
  const { repository } = run.input as { repository?: string };
  return run.itemId === null || !repository || repositories.includes(repository)
    ? repositories
    : [repository, ...repositories];
}

const GOES_ON =
  "The end of the text. It is too long for this page, but the agent gets all of it. Read it in the tracker first.";
/* Security: An issue can come from anybody, so whoever says yes to it must know that they don't see all of it. */
const goesOn = ({ itemId, input }: Run, show: unknown) => {
  const { text } = input as { text?: string };
  const long = itemId !== null && text !== undefined && text.length >= MOST_TEXT;
  return long && (show as { text?: string } | undefined)?.text === text ? [GOES_ON] : [];
};

export const askedOf = (kit: Kit, run: Run, id: string, repositories: readonly string[]) => {
  const { takes, missing } = callOf(kit, run, id);
  const from = run.definition.steps[id]!.takes.show as string;
  const contract = contractOf(kit, run, from);
  const only = changesOf(contract);
  return {
    ...{ from, contract, missing, show: takes.show as unknown },
    notes: (takes.notes ?? []) as readonly { things: readonly Thing[] }[],
    form: contract && only ? formOf(contract, takes.show, repositories, only) : null,
  };
};

const whereOf = (kit: Kit, run: Run, id: string, agent: NonNullable<Step["agent"]>) => {
  const { repositories } = run.definition;
  try {
    return agent.where(callOf(kit, run, id).settings, repositories);
  } catch {
    // Why: An update of the plugin can refuse what the file says. The page still has to open, so a person can go on or stop.
    return { repository: null, minutes: LOOK_MINUTES.most };
  }
};

const without = (value: unknown, names: readonly string[]) =>
  Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(([name]) => !names.includes(name)),
  );

export function* sightSteps(q: Q, own: PeopleOptions["own"], run: Run, keys: readonly string[]) {
  const given = [run.input, ...Object.values(run.steps).map(({ gives }) => gives)];
  const known = yield* workStartForKeySteps(q, run.workspaceId, workKeyOf(run.subject));
  const its = [run.itemId, known?.itemId ?? null].filter((one) => one !== null);
  const work = yield* visibleWorkSteps(q, [...new Set([...its, ...workIn(given)])], keys);
  const plugins = new Set(
    [run.trigger, ...Object.values(run.definition.steps).map(({ use }) => use)].map(
      (use) => use.split("/")[0],
    ),
  );
  const theirs = own
    .list()
    .flatMap(({ extension: { definition } }) =>
      plugins.has(definition.name) ? (definition.hosts ?? []) : [],
    );
  const host = hostAddress("repository", { repository: "a/b" });
  const links = JSON.stringify(given).match(/https:\/\/[^/"\\?#\s]+/g) ?? [];
  const trackers = [...new Set(links.map((link) => link.slice("https://".length)))];
  const hosts = [
    ...theirs,
    ...(host ? [new URL(host).host] : []),
    ...(yield* trackerHostsSteps(q, trackers, keys)),
  ];
  const sight: Sight = { work, hosts };
  return { sight, work: its.flatMap((id) => work.get(id) ?? [])[0] ?? null };
}

function lookedOf(execution: Execution | undefined): WorkflowRunStep["looked"] {
  if (execution?.kind !== "look" || !execution.result) return null;
  const { commands = [], commit = null } = execution.result as {
    commands?: string[];
    commit?: string | null;
  };
  return { commands, commit };
}

function* fileSteps(q: Q, run: Run): Steps<WorkflowRunPage["file"]> {
  if (run.workflow === SHIPPED) return null;
  const { workspaceId, workflow, commit } = run;
  const source = yield* workflowSourceSteps(q, workspaceId);
  const held = (yield* workflowFilesSteps(q, workspaceId)).some((one) => one.workflow === workflow);
  const path = `${PLACE}/${workflow}.yaml`;
  const link =
    source && held && commit
      ? hostAddress("file", { repository: source.repository, commit, path })
      : null;
  return { path, commit, link };
}

export function* pageSteps(
  q: Q,
  { own }: PeopleOptions,
  { kit }: With,
  viewer: Viewer,
  runId: string,
): Steps<WorkflowRunPage | null> {
  const run = yield* workflowRunSteps<Definition>(q, runId);
  if (run?.workspaceId !== viewer.workspaceId) return null;
  const { workspaceId, definition } = run;
  if (!(yield* seesRunSteps(q, run, viewer.userId))) return null;
  const [line] = yield* workflowRunHeadsSteps(q, { workspaceId, teams: null, id: runId, limit: 1 });
  if (!line) return null;

  const open = run.endedAt === null;
  const blocked = open ? yield* personRefusalSteps(q, run, viewer.userId) : null;
  const { sight, work } = yield* sightSteps(q, own, run, viewer.keys);
  const repositories = yield* repositoriesSteps(q, run);
  const names = new Map(
    (yield* workspaceMemberNamesSteps(q, null)).map(({ id, name }) => [id, name]),
  );
  const nameOf = (id: string | undefined) => (id ? (names.get(id) ?? "Somebody who left") : null);
  const executions = new Map(
    (yield* executionsSteps(
      q,
      Object.values(run.steps).flatMap(({ execution }) => execution ?? []),
    )).map((one) => [one.id, one]),
  );
  const titleOf = (id: string) => kit.steps.get(definition.steps[id]!.use)?.title ?? id;
  const order = inOrder(definition);

  const steps = order.map((id): WorkflowRunStep => {
    const step = definition.steps[id]!;
    const row = run.steps[id]!;
    const execution = row.execution ? executions.get(row.execution) : undefined;
    const contract = contractOf(kit, run, id);
    const decided = step.use === DECISION && row.state === "done";
    const value = decided ? (row.gives as { value: unknown }).value : row.gives;
    const { choices = {} } = step.with as { choices?: Readonly<Record<string, string>> };
    const failed = row.state === "failed" || row.state === "unclear";
    const usable =
      !step.optional ||
      after(definition, id).some((one) => ["open", "asking"].includes(run.steps[one]!.state));
    const free = open && !blocked;
    return {
      ...{ name: id, title: titleOf(id), after: before(step), state: row.state },
      ...{ optional: step.optional, tries: execution?.number ?? 0 },
      result: value === undefined ? null : shownOf(contract, value, sight, id),
      looked: lookedOf(execution),
      choice: row.choice ? (choices[row.choice] ?? row.choice) : null,
      reason: row.reason ?? (execution?.state === "waiting" ? execution.reason : null) ?? null,
      hint: row.hint ?? null,
      by: nameOf(row.by),
      mayRetry: free && failed && usable,
      write:
        free && contract && mayWrite(kit, run, id, execution)
          ? formOf(contract, row.gives, repositories)
          : null,
      worked:
        free && contract && row.state === "unclear" ? formOf(contract, {}, repositories) : null,
    };
  });

  const asking = order.filter((id) => open && run.steps[id]!.state === "asking");
  const asks = asking
    .filter((id) => definition.steps[id]!.use === DECISION)
    .map((id): WorkflowAsk => {
      const { from, contract, missing, show, notes, form } = askedOf(kit, run, id, repositories);
      const rest = form
        ? without(
            show,
            form.fields.map(({ name }) => name),
          )
        : show;
      const source = definition.steps[from];
      return {
        ...{ step: id, title: titleOf(id), form },
        missing: [...missing, ...goesOn(run, show)],
        show: shownOf(contract, rest, sight, "show"),
        notes: notes.map((note, index) => shownOf(Evidence, note, sight, String(index))),
        buttons: buttonsOf(run, id),
        mayAskAgain: !!source && !!kit.steps.get(source.use)?.ask,
      };
    });
  const machines = asking
    .filter((id) => definition.steps[id]!.use !== DECISION)
    .flatMap((id): WorkflowMachineAsk[] => {
      const agent = kit.steps.get(definition.steps[id]!.use)?.agent;
      if (!agent) return [];
      const { repository, minutes } = whereOf(kit, run, id, agent);
      return [
        {
          ...{ step: id, title: titleOf(id), repository },
          minutes: Math.min(LOOK_MINUTES.most, Math.max(LOOK_MINUTES.least, Math.round(minutes))),
        },
      ];
    });

  return {
    ...lineOf(line, !blocked),
    ...{ revision: run.revision, open, blocked, work, why: run.why },
    file: yield* fileSteps(q, run),
    replacedBy: run.closed === "replaced" ? yield* nextWorkflowRunSteps(q, run) : null,
    trigger: {
      title: kit.triggers.get(run.trigger)?.title ?? run.trigger,
      shown: shownOf(contractOf(kit, run, "trigger"), run.input, sight, "trigger"),
    },
    ...{ steps, asks, machines },
  };
}
