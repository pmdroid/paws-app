import type { LiveStatusOptions } from "../dashboard";
import { runsSeenSteps } from "./access";
import type { Kit } from "./definition";
import type { PeopleOptions } from "./run-page";

type RunSights = NonNullable<LiveStatusOptions["runSights"]>;

/* Why: Paws' own parts are always there, and a plugin that is off offers none of its parts. */
export const pluginsOf = ({ steps }: Kit): Awaited<ReturnType<RunSights["plugins"]>> => ({
  titleOf: (use) => steps.get(use)?.title,
  missing: (use) => !use.startsWith("paws/") && !steps.has(use),
});

/* Invariant: What the other pages need to show the steps of a run as its own page does. */
export const createRunSights = ({ contextOf }: Pick<PeopleOptions, "contextOf">): RunSights => ({
  seen: runsSeenSteps,
  plugins: async (workspaceId) => pluginsOf((await contextOf(workspaceId)).kit),
});
