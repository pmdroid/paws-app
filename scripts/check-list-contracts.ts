import type { z } from "zod";
import type { alertsContract } from "../src/alerts";
import type { HealthAlert } from "../src/dashboard/src/client/health-alerts";
import type { IssueSources, sourceContracts } from "../src/issue-sources";

type Matches<T, R extends T> = R;
type Identities = { sources: Awaited<ReturnType<IssueSources["identities"]>> };
export type ListResponses = [
  Matches<HealthAlert[], z.infer<(typeof alertsContract.responses)[200]>>,
  Matches<Identities, z.infer<(typeof sourceContracts.identities.responses)[200]>>,
];
