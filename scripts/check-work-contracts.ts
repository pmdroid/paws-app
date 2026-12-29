import type { z } from "zod";
import type { ProposedWork } from "../src/dashboard/src/client/new-work";
import type { SetWorkRelationsResult } from "../src/intake";
import type { StartedWork, WorkFormOptions, workContracts } from "../src/work-start";

type Routes = typeof workContracts;
type Matches<Expected, Actual extends Expected> = Actual;
export type WorkResponses = [
  Matches<WorkFormOptions, z.infer<Routes["form"]["responses"][200]>>,
  Matches<StartedWork, z.infer<Routes["start"]["responses"][200 | 201]>>,
  Matches<{ proposals: ProposedWork[] }, z.infer<Routes["proposals"]["responses"][200]>>,
  Matches<ProposedWork, z.infer<Routes["propose"]["responses"][200 | 201]>>,
  Matches<
    Extract<SetWorkRelationsResult, { ok: true }>,
    z.infer<Routes["relations"]["responses"][200]>
  >,
];
