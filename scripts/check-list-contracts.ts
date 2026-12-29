import type { z } from "zod";
import type { alertsContract } from "../src/alerts";
import type { InstalledAgentsResponse } from "../src/dashboard";
import type { HealthAlert } from "../src/dashboard/src/client/health-alerts";
import type { IssueSources, sourceContracts } from "../src/issue-sources";
import type { agentsContract } from "../src/server";

type Matches<T, R extends T> = R;
type Identities = { sources: Awaited<ReturnType<IssueSources["identities"]>> };
export type ListResponses = [
  Matches<InstalledAgentsResponse, z.infer<(typeof agentsContract.responses)[200]>>,
  Matches<HealthAlert[], z.infer<(typeof alertsContract.responses)[200]>>,
  Matches<Identities, z.infer<(typeof sourceContracts.identities.responses)[200]>>,
];
