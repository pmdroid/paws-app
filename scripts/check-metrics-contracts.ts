import type { z } from "zod";
import type { metricContracts } from "../src/settings";
import type {
  MetricSeries,
  MetricStep,
  SlowDbCallSite,
  readCloseoutLatency,
  readStartupTimes,
} from "../src/metrics";
import type { renderPerformance } from "../src/dashboard/src/client/performance";

type View = NonNullable<Parameters<typeof renderPerformance>[0]["data"]>;
type Metrics = Pick<View, "from" | "to" | "series"> & {
  step: MetricStep;
  series: MetricSeries[];
  slowestDatabaseCalls: SlowDbCallSite[];
};
type Report = Omit<View, "series"> & {
  startup?: Awaited<ReturnType<typeof readStartupTimes>>;
  closeoutLatency?: Awaited<ReturnType<typeof readCloseoutLatency>>;
};
type Fits<Client, Reply extends Client> = Reply;
export type Responses = [
  Fits<Metrics, z.infer<(typeof metricContracts.metrics.responses)[200]>>,
  Fits<Report, z.infer<(typeof metricContracts.stages.responses)[200]>>,
];
