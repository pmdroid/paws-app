import { z } from "zod";
import {
  workflowTeamMachinesSteps,
  workspaceMemberSteps,
  type Db,
  type Execution,
  type Q,
  type Steps,
} from "../db";
import { lookKind, Refused, type ExecutionKind, type LookStep } from "../executions";
import { LOOK_MINUTES, type RunnerLook, type RunnerProfile } from "../runner-protocol";
import { canStartWork } from "../workspace";
import { personRefusalSteps, runRefusalSteps } from "./access";
import type { Offered } from "./kit";
import { toldOf } from "./question";
import { callStepSteps, doingOf } from "./run-step";
import { NO_MACHINES, startsItself, type Run } from "./runner";

export type LookProfile = Omit<RunnerProfile, "fast"> & { provider?: string };
export type LookMachines = Readonly<{
  /* Invariant: What an agent needs to work in a repository, as its main branch says now. It throws `Refused` with what is missing. */
  repository(
    name: string,
    signal: AbortSignal,
  ): Promise<{ profile: LookProfile } & Pick<RunnerLook, "commit" | "runtimes">>;
  /* Invariant: One step towards the agent's start, with the execution locked. */
  stepSteps(
    q: Q,
    job: {
      workspaceId: string;
      executionId: string;
      /* Invariant: A real person: the one who pressed, or the admin who allowed it. */
      memberUserId: string;
      profile: LookProfile;
      prompt: string;
      look: RunnerLook;
    },
  ): Steps<LookStep>;
}>;

type Job = Readonly<{
  run: Run;
  id: string;
  profile: LookProfile;
  prompt: string;
  look: RunnerLook;
}>;

const promptOf = (told: readonly string[], { repository, commit, minutes }: RunnerLook) =>
  [
    ...told,
    `You are in a checkout of ${repository} at ${commit.slice(0, 12)}, on a virtual machine that nobody else uses. Run whatever helps. Paws deletes the machine afterwards and takes no change from it, so don't commit or push anything.`,
    `You have ${minutes} minutes. Hand your answer over with the tool "answer" before that. Without it nobody sees what you found.`,
  ].join("\n\n");

export function lookStepKind(options: {
  store: Db;
  kitOf(workspaceId: string): Promise<Offered>;
  ended(execution: Execution): Promise<void>;
  machines: LookMachines;
  now(): number;
}): ExecutionKind {
  const { store, kitOf, ended, machines, now } = options;
  return lookKind<Job>({
    store,
    ended,
    async jobOf(execution, signal, hold) {
      const { run, id, step, call, hint } = await doingOf(store, kitOf, execution);
      const { agent } = step;
      if (!agent) throw new Refused("This step asks no agent.");
      await store.transaction((q) => callStepSteps(q, hold, execution, null, now()));
      const { repositories } = run.definition;
      const { repository, minutes: wanted } = agent.where(call.settings, repositories);
      if (!repository || !repositories.includes(repository))
        throw new Refused("The workflow has to name one of its repositories for this step.");
      const { profile, commit, runtimes } = await machines.repository(repository, signal);
      const look: RunnerLook = {
        ...{ repository, commit },
        minutes: Math.min(LOOK_MINUTES.most, Math.max(LOOK_MINUTES.least, Math.round(wanted))),
        answer: z.toJSONSchema(agent.answer) as RunnerLook["answer"],
        ...(runtimes?.length ? { runtimes } : {}),
      };
      const { told } = toldOf({ ...agent.question(call, repositories), ...(hint ? { hint } : {}) });
      return { run, id, profile, prompt: promptOf(told, look), look };
    },
    *stepSteps(q, execution, { run, id, profile, prompt, look }) {
      const { workspaceId, id: executionId, allowedBy } = execution;
      const { by } = run.steps[id]!;
      /* Security: An admin may have changed the team since, and the person who pressed may have lost the access. */
      const no = by ? yield* personRefusalSteps(q, run, by) : yield* runRefusalSteps(q, run);
      if (no) return { failed: no };
      const { machines: allowed } = yield* workflowTeamMachinesSteps(q, workspaceId, run.team);
      if (allowed === "off" || !allowedBy) return { failed: NO_MACHINES };
      if (!by && !(allowed === "automatic" && startsItself(run, id)))
        return { failed: "A person has to start virtual machines for this team now." };
      const member = yield* workspaceMemberSteps(q, workspaceId, allowedBy);
      if (!canStartWork(member).allowed)
        return {
          failed:
            "The admin who allowed virtual machines has no access any more. Another admin can allow them.",
        };
      if (!by && member?.role !== "admin")
        return {
          failed:
            "Whoever allowed virtual machines is no admin any more. An admin can allow them again.",
        };
      return yield* machines.stepSteps(q, {
        ...{ workspaceId, executionId, memberUserId: allowedBy, profile, prompt, look },
      });
    },
  });
}
