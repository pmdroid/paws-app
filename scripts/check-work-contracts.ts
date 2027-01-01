import type { WorkScheduleRecord } from "../src/db";
import type { z } from "zod";
import type { ProposedWork, WorkTemplate } from "../src/dashboard/src/client/new-work";
import type { SetWorkRelationsResult } from "../src/intake";
import type { StartedWork, WorkFormOptions, workContracts } from "../src/work-start";

type Routes = typeof workContracts;
type Matches<Expected, Actual extends Expected> = Actual;
type Schedule = WorkScheduleRecord & { itemId: string };
export type WorkResponses = [
  Matches<{ schedules: Schedule[] }, z.infer<Routes["schedules"]["responses"][200]>>,
  Matches<Schedule, z.infer<Routes["createSchedule"]["responses"][201]>>,
  Matches<Schedule, z.infer<Routes["updateSchedule"]["responses"][200]>>,
  Matches<{ templates: WorkTemplate[] }, z.infer<Routes["templates"]["responses"][200]>>,
  Matches<WorkTemplate, z.infer<Routes["createTemplate"]["responses"][201]>>,
  Matches<WorkTemplate, z.infer<Routes["updateTemplate"]["responses"][200]>>,
  Matches<{ ok: true }, z.infer<Routes["removeTemplate"]["responses"][200]>>,
  Matches<
    { itemId: string; archived: boolean; version: number },
    z.infer<Routes["archive"]["responses"][200]>
  >,
  Matches<WorkFormOptions, z.infer<Routes["form"]["responses"][200]>>,
  Matches<StartedWork, z.infer<Routes["start"]["responses"][200 | 201]>>,
  Matches<{ proposals: ProposedWork[] }, z.infer<Routes["proposals"]["responses"][200]>>,
  Matches<ProposedWork, z.infer<Routes["propose"]["responses"][200 | 201]>>,
  Matches<
    Extract<SetWorkRelationsResult, { ok: true }>,
    z.infer<Routes["relations"]["responses"][200]>
  >,
];
