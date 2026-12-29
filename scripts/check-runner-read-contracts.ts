import type { z } from "zod";
import type { Usage } from "../src/dashboard/src/client/runners";
import type { RunnerHealth, runnerHealthContract } from "../src/runner-health";
import type { runnerUsageContract } from "../src/runner-placement";
import type { WorkspaceVmHostsView, vmHostsListContract } from "../src/vm-hosts";

type Matches<Expected, Actual extends Expected> = Actual;
export type RunnerReadResponses = [
  Matches<{ usage: Usage[] }, z.infer<(typeof runnerUsageContract.responses)[200]>>,
  Matches<WorkspaceVmHostsView, z.infer<(typeof vmHostsListContract.responses)[200]>>,
  Matches<
    Awaited<ReturnType<RunnerHealth["list"]>>,
    z.infer<(typeof runnerHealthContract.responses)[200]>
  >,
];
