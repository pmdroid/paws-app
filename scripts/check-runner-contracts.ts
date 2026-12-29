import type { vmHostContracts, VmHostView } from "../src/vm-hosts";
import type { z } from "zod";
import type { HostEnrollment, Runner } from "../src/dashboard/src/client/runners";
import type { runnerContracts } from "../src/runner-control";

type ResponseOf<T extends { responses: { 200: z.ZodType } }> = z.infer<T["responses"][200]>;
type Matches<Expected, Actual extends Expected> = Actual;
type Routes = typeof runnerContracts;
type List = {
  runners: Runner[];
  serverVersion?: string | null;
  latestRunnerVersion?: string | null;
};
export type RunnerResponses = [
  Matches<List, ResponseOf<Routes["list"]>>,
  Matches<HostEnrollment, ResponseOf<Routes["enroll"]>>,
  Matches<{ ok: true }, ResponseOf<Routes["status"]>>,
  Matches<{ ok: true }, ResponseOf<Routes["repositories"]>>,
  Matches<VmHostView, ResponseOf<typeof vmHostContracts.GET>>,
  Matches<VmHostView, ResponseOf<typeof vmHostContracts.PUT>>,
  Matches<VmHostView, ResponseOf<typeof vmHostContracts.DELETE>>,
];
