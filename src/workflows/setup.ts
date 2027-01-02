import { hostAddress, type Clock } from "../core";
import type {
  WorkflowFile,
  WorkflowSettingsResponse,
  WorkflowsResponse,
  WorkflowTeamRequest,
} from "../dashboard";
import {
  auditWorkspaceAccessSteps,
  connectedRepositoriesSteps,
  listWorkspaceMembersSteps,
  removeWorkflowTeamSteps,
  saveWorkflowSourceSteps,
  saveWorkflowTeamSteps,
  setWorkflowTeamMachinesSteps,
  workflowFilesSteps,
  workflowSourceSteps,
  workflowTeamsSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type Db,
  type Q,
  type Steps,
} from "../db";
import { canStartWork } from "../workspace";
import { teamsOfSteps } from "./access";
import { problems, type Definition, type Kit } from "./definition";
import { DEFAULT } from "../issue-flows";
import { pickProblemsSteps } from "../helper-models";
import { foundFiles, type FoundFile } from "./reading";
import type { With } from "./runner";

export type SetupOptions = Readonly<{
  store: Db;
  clock: Pick<Clock, "now">;
  contextOf(workspaceId: string): Promise<With>;
  /* Invariant: Asks the worker to read the files. It never waits for the network. */
  readNow(): Promise<void>;
}>;
type Who = Readonly<{ workspaceId: string; userId: string }>;
/* Why: A person reads these words, so they say what to do. */
export type Saved = Readonly<{ ok: true } | { ok: false; reason: string }>;
const SAVED: Saved = { ok: true };
const no = (reason: string): Saved => ({ ok: false, reason });

const settingText = (value: unknown) =>
  Array.isArray(value)
    ? value.join(", ")
    : typeof value === "object"
      ? JSON.stringify(value)
      : String(value);

function* fileSteps(
  q: Q,
  kit: Kit,
  { row, found }: FoundFile,
  { workspaceId, repository }: { workspaceId: string; repository: string | null },
): Steps<WorkflowFile> {
  const definition = row.definition as Definition | null;
  /* Why: A plugin can go after a file was read. Then the file is right, and still nothing can start it. */
  const live = found.kind === "file" ? definition : null;
  const missing = live ? problems(kit, live) : [];
  const picks = live ? yield* pickProblemsSteps(q, workspaceId, live.steps) : [];
  const shown = [...missing, ...picks.map(({ text }) => text)];
  const { workflow, team, path, commit, problem } = row;
  return {
    ...{ id: workflow, team, path, title: definition?.title ?? null },
    link: repository && commit ? hostAddress("file", { repository, commit, path }) : null,
    triggers: (definition?.trigger ?? []).map(({ use, with: settings }) => ({
      title: kit.triggers.get(use)?.title ?? use,
      settings: Object.entries(settings).map(([name, value]) => ({
        ...{ name, value: settingText(value) },
      })),
    })),
    problem: problem ?? (found.kind === "none" ? found.reason : shown.join(" ") || null),
    runs: found.kind === "file" && !missing.length && picks.every(({ optional }) => optional),
  };
}

const isDefault = ({ id }: WorkflowFile) => id === DEFAULT;

export function createSetup({ store, clock, contextOf, readNow }: SetupOptions) {
  function* auditSteps(q: Q, { workspaceId, userId }: Who, action: string, subject: string) {
    yield* auditWorkspaceAccessSteps(q, { workspaceId, userId, action, subject, now: clock.now() });
  }

  return {
    /* Security: Files of a team are for its people and admins. Those for everybody show to every member. */
    async overview({ workspaceId, userId }: Who): Promise<WorkflowsResponse> {
      const { kit } = await contextOf(workspaceId);
      return store.run(function* (q) {
        const mine = yield* teamsOfSteps(q, workspaceId, userId);
        const teams = yield* workflowTeamsSteps(q, workspaceId);
        const source = yield* workflowSourceSteps(q, workspaceId);
        const rows = yield* workflowFilesSteps(q, workspaceId);
        const repository = source?.repository ?? null;
        const files: WorkflowFile[] = [];
        for (const file of foundFiles(rows, teams)) {
          const { team } = file.row;
          if (!mine || team === null || mine.includes(team))
            files.push(yield* fileSteps(q, kit, file, { workspaceId, repository }));
        }
        files.sort((a, b) => Number(isDefault(b)) - Number(isDefault(a)));
        return {
          source: source && {
            ...{ repository: source.repository, commit: source.commit },
            link: source.commit
              ? hostAddress("commit", { repository: source.repository, commit: source.commit })
              : null,
            ...{ readAt: source.readAt, problem: source.problem },
          },
          ...{ files, teams: mine ?? teams.map(({ name }) => name) },
        };
      });
    },

    async readAgain({ workspaceId, userId }: Who): Promise<Saved> {
      const may = canStartWork(
        await store.run((q) => workspaceMemberSteps(q, workspaceId, userId)),
      );
      if (!may.allowed) return no(may.reason);
      await readNow();
      return SAVED;
    },

    async settings(workspaceId: string): Promise<WorkflowSettingsResponse> {
      return store.run(function* (q) {
        const members = yield* listWorkspaceMembersSteps(q, workspaceId);
        const names = new Map(members.map(({ id, name }) => [id, name]));
        return {
          repository: (yield* workflowSourceSteps(q, workspaceId))?.repository ?? null,
          repositories: yield* connectedRepositoriesSteps(q, workspaceId),
          people: members.filter(workspaceMemberUsable).map(({ id, name }) => ({ id, name })),
          teams: (yield* workflowTeamsSteps(q, workspaceId)).map(({ machinesBy, ...team }) => ({
            ...{ ...team, machinesBy: machinesBy && (names.get(machinesBy) ?? null) },
          })),
        };
      });
    },

    async saveSource(who: Who, repository: string | null): Promise<Saved> {
      const saved = await store.transaction(function* (q): Steps<Saved> {
        const { workspaceId } = who;
        const connected = yield* connectedRepositoriesSteps(q, workspaceId);
        if (repository !== null && !connected.includes(repository))
          return no(`${repository} isn't connected to this workspace.`);
        yield* saveWorkflowSourceSteps(q, workspaceId, repository);
        yield* auditSteps(q, who, "settings.workflow-source", repository ?? "none");
        return SAVED;
      });
      if (saved.ok && repository !== null) await readNow();
      return saved;
    },

    async saveTeam(who: Who, name: string, team: WorkflowTeamRequest): Promise<Saved> {
      return store.transaction(function* (q): Steps<Saved> {
        const { workspaceId, userId } = who;
        const { machines } = team;
        const people = [...new Set(team.people)];
        const repositories = [...new Set(team.repositories)];
        const held = (yield* workflowTeamsSteps(q, workspaceId)).find((one) => one.name === name);
        const members = (yield* listWorkspaceMembersSteps(q, workspaceId)).filter(
          workspaceMemberUsable,
        );
        /* Why: Somebody can leave while the form is open. An admin takes them out, and Paws doesn't do it unseen. */
        if (people.some((id) => !members.some((one) => one.id === id)))
          return no("Somebody in this team isn't an active member any more. Take them out first.");
        const connected = yield* connectedRepositoriesSteps(q, workspaceId);
        const other = repositories.find((one) => !connected.includes(one));
        if (other) return no(`${other} isn't connected to this workspace.`);
        yield* saveWorkflowTeamSteps(q, workspaceId, { name, people, repositories });
        yield* auditSteps(q, who, "settings.workflow-team", name);
        /* Security: Machines start on this admin's word, so another admin who saves the team takes over from one who left or is no admin any more. */
        const by = yield* workspaceMemberSteps(q, workspaceId, held?.machinesBy ?? "");
        const left = machines !== "off" && !(by?.role === "admin" && canStartWork(by).allowed);
        if ((held?.machines ?? "off") !== machines || left)
          yield* setWorkflowTeamMachinesSteps(q, {
            ...{ workspaceId, name, machines, by: userId, now: clock.now() },
          });
        return SAVED;
      });
    },

    async removeTeam(who: Who, name: string): Promise<Saved> {
      await store.transaction(function* (q) {
        yield* removeWorkflowTeamSteps(q, who.workspaceId, name, clock.now());
        yield* auditSteps(q, who, "settings.workflow-team-removed", name);
      });
      return SAVED;
    },
  };
}
